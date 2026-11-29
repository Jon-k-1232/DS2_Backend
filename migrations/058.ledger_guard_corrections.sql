-- Replace the functions in place on the triggers installed by 029, 038, 043 and 045.
CREATE OR REPLACE FUNCTION ds2_receipt_payment_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF EXISTS (
    SELECT 1 FROM ar_applications a
    LEFT JOIN payment_receipts r ON r.receipt_id = a.receipt_id
    LEFT JOIN client_credit_lots lot ON lot.credit_id = a.credit_id
    WHERE a.compatibility_payment_id = OLD.payment_id
      AND (r.source_kind = 'manual' OR lot.kind = 'held_receipt')
 ) THEN
 RAISE EXCEPTION 'Receipt application is immutable; correct it through its receipt before finalization' USING ERRCODE='P0409';END IF;
 IF TG_OP='DELETE' THEN RETURN OLD;END IF;RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ds2_guard_billing_entity() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE r jsonb;oldr jsonb;eid integer;old_eid integer;ctx integer;target integer;ref integer;spec text;rt text;rk text;col text;cid integer;locked text;
BEGIN
 r:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 ctx:=NULLIF(current_setting('app.billing_entity_id',true),'')::integer;
 eid:=ds2_effective_entity((r->>'account_id')::integer,TG_TABLE_NAME,(r->>TG_ARGV[0])::integer,(r->>'billing_entity_id')::integer);
 IF TG_OP='INSERT' THEN
  -- Internal evidence inherits its linked source, never today's default.
  IF NEW.billing_entity_id IS NULL AND TG_TABLE_NAME='retainer_events' THEN
   SELECT ds2_effective_entity(account_id,'customer_retainers_and_prepayments',retainer_id,billing_entity_id) INTO target
   FROM customer_retainers_and_prepayments WHERE account_id=NEW.account_id AND retainer_id=(r->>'root_retainer_id')::integer;
  ELSIF NEW.billing_entity_id IS NULL AND TG_TABLE_NAME='invoice_issues' THEN
   SELECT ds2_effective_entity(account_id,'customer_invoices',customer_invoice_id,billing_entity_id) INTO target
   FROM customer_invoices WHERE account_id=NEW.account_id AND customer_invoice_id=(r->>'invoice_id')::integer;
  END IF;
  NEW.billing_entity_id:=COALESCE(NEW.billing_entity_id,ctx,target);eid:=NEW.billing_entity_id;r:=to_jsonb(NEW);
 END IF;
 IF TG_TABLE_NAME IN ('timesheet_entries','ai_time_tracker_transaction_suggestions','customer_jobs','customer_payments_processed') AND eid IS NULL THEN RETURN COALESCE(NEW,OLD);END IF;
 IF eid IS NULL AND TG_OP='INSERT' THEN RAISE EXCEPTION 'Choose a billing entity' USING ERRCODE='P0400';END IF;
 IF ctx IS NOT NULL AND eid IS NOT NULL AND ctx<>eid THEN RAISE EXCEPTION 'The record belongs to another billing entity' USING ERRCODE='P0409';END IF;
 IF TG_OP IN('UPDATE','DELETE') AND TG_TABLE_NAME='customer_invoices' AND EXISTS(SELECT 1 FROM billing_cutover_allocations a WHERE a.account_id=(r->>'account_id')::integer AND a.source_root_id=COALESCE((r->>'parent_invoice_id')::integer,(r->>'customer_invoice_id')::integer) AND (r->>'created_at')::timestamp<=(a.created_at AT TIME ZONE 'UTC')) THEN
  RAISE EXCEPTION 'The original cutover source is immutable; append a business snapshot' USING ERRCODE='P0409';END IF;
 IF TG_OP='UPDATE' THEN
  oldr:=to_jsonb(OLD);old_eid:=ds2_effective_entity(OLD.account_id,TG_TABLE_NAME,(oldr->>TG_ARGV[0])::integer,OLD.billing_entity_id);
  -- Migration 044 matches the following reclassification IF byte for byte.
  -- Supply its legacy JSON key from the real column; only explicit false allows assignment.
  IF TG_TABLE_NAME='customer_payments_processed' THEN
   oldr:=oldr || jsonb_build_object('is_processed', OLD.is_payment_processed IS NOT FALSE);
  END IF;
  IF OLD.billing_entity_id IS DISTINCT FROM NEW.billing_entity_id AND NOT(TG_TABLE_NAME='customer_payments_processed' AND oldr->>'is_processed'='false' AND OLD.billing_entity_id IS NULL) AND NOT(TG_TABLE_NAME='recurring_customers' AND OLD.billing_entity_id IS NULL AND old_eid=NEW.billing_entity_id) THEN
   locked:=ds2_locked_invoice(TG_TABLE_NAME,(oldr->>TG_ARGV[0])::integer,OLD.account_id);
   IF locked IS NOT NULL THEN RAISE EXCEPTION 'Entity cannot change on sent invoice %',locked USING ERRCODE='P0409';END IF;
   IF NULLIF(btrim(current_setting('ds2.reason',true)),'') IS NULL THEN RAISE EXCEPTION 'Entity reclassification requires a reason' USING ERRCODE='P0400';END IF;
   IF NOT EXISTS(SELECT 1 FROM users WHERE account_id=OLD.account_id AND user_id=NULLIF(current_setting('app.actor_user_id',true),'')::integer AND lower(access_level) IN('admin','super admin')) THEN
    RAISE EXCEPTION 'Only admins can reclassify work' USING ERRCODE='P0403';END IF;
  END IF;
 END IF;
 IF eid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM billing_entities WHERE account_id=(r->>'account_id')::integer AND billing_entity_id=eid) THEN RAISE EXCEPTION 'Billing entity not found in this account' USING ERRCODE='P0404';END IF;
 IF TG_OP='INSERT' AND eid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM billing_entities WHERE billing_entity_id=eid AND active)
 AND NULLIF(current_setting('ds2.reason',true),'') IS NULL THEN RAISE EXCEPTION 'Billing entity is inactive' USING ERRCODE='P0409';END IF;
 -- Deterministic same-account/customer/entity links, including internal snapshots.
 IF TG_OP<>'DELETE' THEN
 FOREACH spec IN ARRAY ARRAY['customer_invoice_id:customer_invoices:customer_invoice_id','parent_invoice_id:customer_invoices:customer_invoice_id','invoice_id:customer_invoices:customer_invoice_id','retainer_id:customer_retainers_and_prepayments:retainer_id','parent_retainer_id:customer_retainers_and_prepayments:retainer_id','root_retainer_id:customer_retainers_and_prepayments:retainer_id','customer_job_id:customer_jobs:customer_job_id'] LOOP
  col:=split_part(spec,':',1);rt:=split_part(spec,':',2);rk:=split_part(spec,':',3);
  IF col=TG_ARGV[0] OR TG_TABLE_NAME IN ('customer_payments_processed','timesheet_entries','ai_time_tracker_transaction_suggestions') THEN CONTINUE;END IF;
  ref:=NULLIF(r->>col,'')::integer;
  IF ref IS NOT NULL AND ref>0 AND(TG_OP='INSERT' OR oldr->col IS DISTINCT FROM r->col OR old_eid IS DISTINCT FROM eid) THEN
   EXECUTE format('SELECT ds2_effective_entity(account_id,%L,%I,billing_entity_id),customer_id FROM %I WHERE account_id=$1 AND %I=$2',rt,rk,rt,rk) INTO target,cid USING (r->>'account_id')::integer,ref;
   IF cid IS NULL OR cid IS DISTINCT FROM (r->>'customer_id')::integer OR(target IS DISTINCT FROM eid AND NOT(rt='customer_jobs' AND target IS NULL) AND NOT(rt='customer_invoices' AND ((TG_TABLE_NAME='customer_invoices' AND col='parent_invoice_id') OR (TG_TABLE_NAME IN('customer_payments','customer_writeoffs') AND col='customer_invoice_id')) AND EXISTS(SELECT 1 FROM billing_cutover_allocations a WHERE a.account_id=(r->>'account_id')::integer AND a.customer_id=cid AND a.source_root_id=ref AND a.billing_entity_id=eid))) THEN
    RAISE EXCEPTION 'Selected % belongs to another client or entity',col USING ERRCODE='P0409';
   END IF;
  END IF;
 END LOOP;
 END IF;
 RETURN COALESCE(NEW,OLD);
END $$;

CREATE OR REPLACE FUNCTION ds2_recurring_occurrence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p recurring_customers;t customer_transactions; BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Recurring periods cannot be deleted; skip with a reason' USING ERRCODE='P0409';END IF;
 SELECT * INTO p FROM public.recurring_customers WHERE recurring_customer_id=NEW.plan_id;
 IF (p.account_id, p.customer_id, p.billing_entity_id)
    IS DISTINCT FROM (NEW.account_id, NEW.customer_id, NEW.billing_entity_id) THEN RAISE EXCEPTION 'Recurring plan scope mismatch' USING ERRCODE='P0409';END IF;
 IF TG_OP='UPDATE' AND (OLD.state<>'generated' OR (to_jsonb(NEW)-ARRAY['state','version']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','version'])) THEN
  RAISE EXCEPTION 'Recurring occurrence identity and issued or skipped periods are locked' USING ERRCODE='P0409';END IF;
 IF TG_OP='UPDATE' AND COALESCE(current_setting('app.recurring_write',true),'')<>'on' THEN RAISE EXCEPTION 'Use recurring charge actions' USING ERRCODE='P0409';END IF;
 IF NEW.transaction_id IS NOT NULL THEN
  SELECT * INTO t FROM public.customer_transactions WHERE transaction_id=NEW.transaction_id;
  IF (t.account_id, t.customer_id, t.billing_entity_id, t.transaction_type, t.is_excess_to_subscription, t.quantity)
     IS DISTINCT FROM (NEW.account_id, NEW.customer_id, NEW.billing_entity_id, 'Charge', false, 1) THEN RAISE EXCEPTION 'Recurring charge scope mismatch' USING ERRCODE='P0409';END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ds2_work_cost_snapshot() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE uid integer; olduid integer; rate numeric; bill numeric; src timesheet_entries; est legacy_work_cost_estimates; changed boolean; recompute boolean; why text; minutes numeric;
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
   -- 6-minute units rounded up: numeric division so 5 -> 1, 6 -> 1, 7 -> 2, 12 -> 2.
   NEW.standard_value_snapshot:=round((ceil(NEW.duration/6.0)*NEW.billing_rate_snapshot/10)::numeric,2);
  ELSE
   NEW.standard_value_snapshot:=OLD.standard_value_snapshot;
  END IF;
 ELSE
  -- An explicitly entered work rate is the standard price; actual labor uses
  -- actual minutes even when the billed quantity rounds up to six minutes.
  IF TG_OP='INSERT' THEN NEW.billing_rate_snapshot:=NEW.unit_cost; END IF;
  NEW.standard_value_snapshot:=round((NEW.quantity*COALESCE(NEW.billing_rate_snapshot,NEW.unit_cost))::numeric,2);
 END IF;
 RETURN NEW;
END $$;
