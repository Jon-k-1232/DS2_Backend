-- Existing hours and issued evidence retain their stored values.
ALTER TABLE public.billing_entities
 ADD COLUMN IF NOT EXISTS billing_increment_minutes integer NOT NULL DEFAULT 6
 CHECK (billing_increment_minutes IN (1, 5, 6, 10, 15));

-- Drop the two dependent projections only during the type change. Removing
-- the numeric(10,2) typmod retains the original scale of existing quantities.
DO $$
DECLARE scoped_view text; read_view text; restore_access text[]; cmd text;
BEGIN
 IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
            AND table_name='customer_transactions' AND column_name='quantity' AND numeric_scale=2) THEN
  scoped_view := pg_get_viewdef('billing_scope.customer_transactions'::regclass);
  read_view := pg_get_viewdef('billing_reads.customer_transactions'::regclass);
  -- Recreating a view resets its owner and explicit grants. Restore the
  -- original access for both projections (including column-specific grants).
  WITH views AS (
   SELECT c.*, format('%I.%I',n.nspname,c.relname) AS qualified_name
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE c.oid IN ('billing_scope.customer_transactions'::regclass,'billing_reads.customer_transactions'::regclass)
  ), privileges AS (
   SELECT v.qualified_name, v.relacl AS acl, '' AS cols FROM views v
   UNION ALL
   SELECT v.qualified_name, a.attacl, format(' (%I)',a.attname)
   FROM views v JOIN pg_attribute a ON a.attrelid=v.oid WHERE a.attacl IS NOT NULL
  ), statements AS (
   SELECT 1 AS ord, format('ALTER VIEW %s OWNER TO %I', qualified_name, pg_get_userbyid(relowner)) AS sql FROM views
   UNION ALL
   SELECT 2, format('GRANT %s%s ON %s TO %s%s', g.privilege_type,p.cols,p.qualified_name,
    CASE WHEN g.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END,
    CASE WHEN g.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
   FROM privileges p CROSS JOIN LATERAL aclexplode(p.acl) g
  ) SELECT array_agg(sql ORDER BY ord) INTO restore_access FROM statements;
  DROP VIEW billing_reads.customer_transactions, billing_scope.customer_transactions;
  ALTER TABLE public.customer_transactions ALTER COLUMN quantity TYPE numeric,
   ADD CONSTRAINT transaction_quantity_precision CHECK (abs(quantity)<100000000 AND quantity=round(quantity,4));
  EXECUTE 'CREATE VIEW billing_scope.customer_transactions AS ' || scoped_view;
  EXECUTE 'CREATE VIEW billing_reads.customer_transactions AS ' || read_view;
  -- A role's default grants can have changed since 049 created the views.
  -- Remove newly inherited grants before replaying their saved permissions.
  FOR cmd IN SELECT format('REVOKE ALL ON %s FROM %s', c.oid::regclass,
     CASE WHEN g.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END)
   FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
   WHERE c.oid IN ('billing_scope.customer_transactions'::regclass,'billing_reads.customer_transactions'::regclass)
    AND g.grantee<>c.relowner GROUP BY c.oid,g.grantee
  LOOP EXECUTE cmd; END LOOP;
  FOREACH cmd IN ARRAY restore_access LOOP EXECUTE cmd; END LOOP;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION public.ds2_billed_hours(minutes numeric, increment_minutes integer)
RETURNS numeric LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT round(ceil(minutes / increment_minutes) * increment_minutes / 60, 4)
$$;

-- The assigned ledger business wins over tracker text. An unresolved tracker
-- can acquire a unique active alias after upload.
CREATE OR REPLACE FUNCTION public.ds2_tracker_pricing_entity(aid integer, entry_id integer, assigned_id integer, raw_name text)
RETURNS integer LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 SELECT coalesce(ds2_effective_entity(aid,'timesheet_entries',entry_id,assigned_id),
    (SELECT ids[1] FROM (SELECT ds2_entity_match(aid,raw_name) AS ids) m WHERE cardinality(ids)=1))
$$;

CREATE OR REPLACE FUNCTION public.ds2_tracker_billing_increment(aid integer, entry_id integer, assigned_id integer, raw_name text)
RETURNS integer LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 SELECT coalesce((
  SELECT b.billing_increment_minutes FROM billing_entities b
  CROSS JOIN (SELECT ds2_tracker_pricing_entity(aid,entry_id,assigned_id,raw_name) AS entity_id) p
  WHERE b.account_id=aid AND (b.billing_entity_id=p.entity_id OR (p.entity_id IS NULL AND b.is_default))
 ),6)
$$;

-- Preserve 056's snapshot rules and 058's protection for posted tracker minutes.
CREATE OR REPLACE FUNCTION public.ds2_work_cost_snapshot() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE uid integer; olduid integer; rate numeric; bill numeric; src timesheet_entries; est legacy_work_cost_estimates; changed boolean; recompute boolean; why text; minutes numeric; increment_minutes integer; old_increment_minutes integer;
BEGIN
 IF TG_TABLE_NAME='timesheet_entries' THEN
  -- user_id can be the uploader. Only the named/matched employee owns cost.
  uid:=COALESCE(NEW.matched_user_id,(SELECT CASE WHEN count(*)=1 THEN min(user_id) END FROM users WHERE account_id=NEW.account_id AND lower(btrim(display_name))=lower(btrim(NEW.employee_name))));
  changed:=TG_OP='INSERT';
  IF TG_OP='UPDATE' THEN
   olduid:=COALESCE(OLD.matched_user_id,(SELECT CASE WHEN count(*)=1 THEN min(user_id) END FROM users WHERE account_id=OLD.account_id AND lower(btrim(display_name))=lower(btrim(OLD.employee_name))));
   -- Resolving a previously unknown owner cannot reconstruct a historical rate.
   -- An explicit correction of an already known owner captures the new rate.
   changed:=NEW.employee_name IS DISTINCT FROM OLD.employee_name OR (olduid IS NOT NULL AND uid IS DISTINCT FROM olduid);
   IF changed THEN
    why:=NULLIF(btrim(current_setting('app.cost_change_reason',true)),'');
    IF why IS NULL THEN RAISE EXCEPTION 'A reason is required when changing the employee on work' USING ERRCODE='P0400'; END IF;
    PERFORM set_config('app.audit_reason',why,true);
   END IF;
   IF NOT changed THEN
    NEW.cost_rate_snapshot:=OLD.cost_rate_snapshot; NEW.cost_rate_source:=OLD.cost_rate_source; NEW.cost_snapshot_at:=OLD.cost_snapshot_at; NEW.billing_rate_snapshot:=OLD.billing_rate_snapshot;
   END IF;
  END IF;
  NEW.actual_duration_minutes:=NEW.duration; NEW.duration_source:='tracker actual';
 ELSE
  -- Keep the original numeric(10,2) representation for hundredth-hour/charge
  -- quantities, including new lines on the six-minute default.
  IF NEW.quantity=round(NEW.quantity,2) THEN NEW.quantity:=round(NEW.quantity,2); END IF;
  uid:=NEW.logged_for_user_id; changed:=TG_OP='INSERT';
  IF TG_OP='UPDATE' THEN
   changed:=NEW.logged_for_user_id IS DISTINCT FROM OLD.logged_for_user_id;
   IF NEW.source_timesheet_entry_id IS DISTINCT FROM OLD.source_timesheet_entry_id THEN RAISE EXCEPTION 'Work source is immutable' USING ERRCODE='P0409'; END IF;
   IF changed THEN
    why:=NULLIF(btrim(current_setting('app.cost_change_reason',true)),'');
    IF why IS NULL THEN RAISE EXCEPTION 'A reason is required when changing the employee on work' USING ERRCODE='P0400'; END IF;
    PERFORM set_config('app.audit_reason',why,true);
   ELSE
    NEW.cost_rate_snapshot:=OLD.cost_rate_snapshot; NEW.cost_rate_source:=OLD.cost_rate_source; NEW.cost_snapshot_at:=OLD.cost_snapshot_at; NEW.billing_rate_snapshot:=OLD.billing_rate_snapshot;
   END IF;
  END IF;
  IF TG_OP='INSERT' AND NEW.source_timesheet_entry_id IS NOT NULL THEN
   SELECT * INTO src FROM timesheet_entries WHERE account_id=NEW.account_id AND timesheet_entry_id=NEW.source_timesheet_entry_id;
   IF NOT FOUND THEN RAISE EXCEPTION 'Tracker source belongs to another account' USING ERRCODE='P0404'; END IF;
   SELECT * INTO est FROM legacy_work_cost_estimates WHERE account_id=NEW.account_id AND table_name='timesheet_entries' AND record_id=src.timesheet_entry_id;
   NEW.cost_rate_snapshot:=COALESCE(src.cost_rate_snapshot,est.cost_rate_snapshot); NEW.cost_rate_source:=COALESCE(src.cost_rate_source,est.cost_rate_source,'unknown');
   NEW.cost_snapshot_at:=COALESCE(src.cost_snapshot_at,est.cost_snapshot_at,clock_timestamp()); NEW.billing_rate_snapshot:=COALESCE(src.billing_rate_snapshot,est.billing_rate_snapshot);
   NEW.actual_duration_minutes:=src.duration; NEW.duration_source:='tracker actual'; changed:=false;
  ELSIF NEW.source_timesheet_entry_id IS NOT NULL THEN
   -- Billing edits keep the minutes captured from the tracker at posting.
   NEW.actual_duration_minutes:=OLD.actual_duration_minutes;
   NEW.duration_source:=OLD.duration_source;
  ELSIF lower(NEW.transaction_type)='time' THEN
   minutes:=NULLIF(current_setting('app.work_minutes',true),'')::numeric;
   IF minutes IS NOT NULL THEN
    NEW.actual_duration_minutes:=minutes; NEW.duration_source:='entered actual';
   ELSIF TG_OP='INSERT' OR NEW.quantity IS DISTINCT FROM OLD.quantity THEN
    NEW.actual_duration_minutes:=NEW.quantity*60; NEW.duration_source:='estimated from quantity';
   ELSE NEW.actual_duration_minutes:=OLD.actual_duration_minutes; NEW.duration_source:=OLD.duration_source; END IF;
  ELSE NEW.actual_duration_minutes:=NULL; NEW.duration_source:='not time'; END IF;
 END IF;
 IF changed THEN
  SELECT cost_rate,billing_rate INTO rate,bill FROM users WHERE account_id=NEW.account_id AND user_id=uid;
  NEW.cost_rate_snapshot:=rate; NEW.cost_rate_source:=CASE WHEN rate IS NULL THEN 'unknown' ELSE 'recorded' END;
  NEW.cost_snapshot_at:=clock_timestamp(); NEW.billing_rate_snapshot:=bill;
 END IF;
 IF TG_TABLE_NAME='timesheet_entries' THEN
  -- Recompute only when a billing input changes: insert, a duration correction, an
  -- owner/employee correction (changed, which recaptures the rate) or a different
  -- captured rate. Any other update (notes, matching an unknown owner, ...) keeps the
  -- stored historical value, including a pre-056 truncated one, and ignores a
  -- caller-supplied standard_value_snapshot.
  recompute:=TG_OP='INSERT' OR changed;
  IF NOT recompute THEN
   recompute:=NEW.duration IS DISTINCT FROM OLD.duration OR NEW.billing_rate_snapshot IS DISTINCT FROM OLD.billing_rate_snapshot;
  END IF;
  IF recompute THEN
   increment_minutes:=ds2_tracker_billing_increment(NEW.account_id,NEW.timesheet_entry_id,NEW.billing_entity_id,NEW.entity);
  ELSIF (NEW.billing_entity_id, NEW.entity) IS DISTINCT FROM (OLD.billing_entity_id, OLD.entity) THEN
   -- Reassignment at the same increment must preserve even pre-056 snapshots.
   old_increment_minutes:=ds2_tracker_billing_increment(OLD.account_id,OLD.timesheet_entry_id,OLD.billing_entity_id,OLD.entity);
   increment_minutes:=ds2_tracker_billing_increment(NEW.account_id,NEW.timesheet_entry_id,NEW.billing_entity_id,NEW.entity);
   recompute:=increment_minutes IS DISTINCT FROM old_increment_minutes;
  END IF;
  IF recompute THEN
   NEW.standard_value_snapshot:=round(ds2_billed_hours(NEW.duration,increment_minutes)*NEW.billing_rate_snapshot,2);
  ELSE
   NEW.standard_value_snapshot:=OLD.standard_value_snapshot;
  END IF;
 ELSE
  -- An explicitly entered work rate is the standard price; actual labor uses
  -- actual minutes even when the billed quantity rounds up.
  IF TG_OP='INSERT' THEN NEW.billing_rate_snapshot:=NEW.unit_cost; END IF;
  NEW.standard_value_snapshot:=round((NEW.quantity*COALESCE(NEW.billing_rate_snapshot,NEW.unit_cost))::numeric,2);
 END IF;
 RETURN NEW;
END $$;
