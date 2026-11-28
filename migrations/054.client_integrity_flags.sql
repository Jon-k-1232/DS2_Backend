SELECT set_config('app.audit_source','migration/054.client_integrity_flags',true);
SELECT set_config('app.audit_reason','Domino guard: open integrity flags block statements until fixed or acknowledged',true);

CREATE TABLE IF NOT EXISTS client_integrity_flags (
 flag_id serial PRIMARY KEY,
 account_id integer NOT NULL REFERENCES accounts(account_id),
 billing_entity_id integer NOT NULL,
 customer_id integer NOT NULL REFERENCES customers(customer_id),
 code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{2,59}$'),
 detail jsonb NOT NULL DEFAULT '{}'::jsonb,
 detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 resolved_at timestamptz,
 resolved_by_user_id integer REFERENCES users(user_id),
 resolution_reason text,
 FOREIGN KEY (account_id,billing_entity_id) REFERENCES billing_entities(account_id,billing_entity_id),
 CHECK ((resolved_at IS NULL) = (resolution_reason IS NULL)),
 CHECK (resolved_by_user_id IS NULL OR resolved_at IS NOT NULL),
 CHECK (resolution_reason IS NULL OR length(btrim(resolution_reason)) BETWEEN 3 AND 500)
);

-- One open flag per client, business and code. A resolved flag stays as history;
-- the next failing check inserts a fresh open row (that is how a flag re-opens).
CREATE UNIQUE INDEX IF NOT EXISTS client_integrity_flags_open
 ON client_integrity_flags(account_id,billing_entity_id,customer_id,code)
 WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS client_integrity_flags_customer
 ON client_integrity_flags(account_id,customer_id,detected_at DESC);

CREATE OR REPLACE FUNCTION ds2_client_integrity_flag_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  RAISE EXCEPTION 'Integrity flags cannot be deleted' USING ERRCODE='P0409';
 ELSIF TG_OP='INSERT' THEN
  IF NEW.resolved_at IS NOT NULL OR NOT EXISTS (SELECT FROM customers WHERE customer_id=NEW.customer_id AND account_id=NEW.account_id) THEN
   RAISE EXCEPTION 'Integrity flag scope mismatch' USING ERRCODE='P0409';
  END IF;
 ELSE
  -- Only the one-way open -> resolved transition; everything else is frozen.
  IF (to_jsonb(OLD)-ARRAY['resolved_at','resolved_by_user_id','resolution_reason'])
     IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['resolved_at','resolved_by_user_id','resolution_reason'])
     OR OLD.resolved_at IS NOT NULL OR NEW.resolved_at IS NULL THEN
   RAISE EXCEPTION 'Frozen integrity flag or invalid transition' USING ERRCODE='P0409';
  END IF;
 END IF;
 IF NEW.resolved_by_user_id IS NOT NULL AND NOT EXISTS (SELECT FROM users WHERE user_id=NEW.resolved_by_user_id AND account_id=NEW.account_id) THEN
  RAISE EXCEPTION 'Integrity flag resolver is not in this account' USING ERRCODE='P0409';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ds2_client_integrity_flag_guard ON client_integrity_flags;
CREATE TRIGGER ds2_client_integrity_flag_guard BEFORE INSERT OR UPDATE OR DELETE ON client_integrity_flags FOR EACH ROW EXECUTE FUNCTION ds2_client_integrity_flag_guard();
DROP TRIGGER IF EXISTS ds2_audit_capture ON client_integrity_flags;
CREATE TRIGGER ds2_audit_capture AFTER INSERT OR UPDATE OR DELETE ON client_integrity_flags FOR EACH ROW EXECUTE FUNCTION ds2_capture_audit('flag_id');
DROP TRIGGER IF EXISTS ds2_audit_no_truncate ON client_integrity_flags;
CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_flags FOR EACH STATEMENT EXECUTE FUNCTION ds2_audit_immutable();

-- Activation boundary of each invariant, per account. Two invariants judge EVENTS and may only fail
-- for work and statements created after their boundary, so history written before the guard existed
-- is shown in Explain but never opens a flag that blocks billing:
--   tracker_source_lost        work created at or after the boundary must keep its tracker source
--   statement_lines_mismatch   statements issued at or after the boundary must balance exactly
-- The other two judge the CURRENT books and clear themselves when fixed, so their rows only record
-- the version of the rule in force: three_view_drift, unbilled_wrong_business_job.
-- The column is a plain timestamp, like created_at on the ledger tables, so the two compare directly.
-- An account with no row for a code (created after the last run) has no boundary: all of its data counts.
CREATE TABLE IF NOT EXISTS client_integrity_activation (
 activation_id serial PRIMARY KEY,
 account_id integer NOT NULL REFERENCES accounts(account_id),
 code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{2,59}$'),
 version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
 activated_at timestamp NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (account_id,code,version)
);
-- Audit capture and immutability are installed BEFORE the boundaries are seeded, so the seed itself is audited.
DROP TRIGGER IF EXISTS ds2_audit_capture ON client_integrity_activation;
CREATE TRIGGER ds2_audit_capture AFTER INSERT OR UPDATE OR DELETE ON client_integrity_activation FOR EACH ROW EXECUTE FUNCTION ds2_capture_audit('activation_id');
DROP TRIGGER IF EXISTS ds2_audit_immutable ON client_integrity_activation;
CREATE TRIGGER ds2_audit_immutable BEFORE UPDATE OR DELETE ON client_integrity_activation FOR EACH ROW EXECUTE FUNCTION ds2_audit_immutable();
DROP TRIGGER IF EXISTS ds2_audit_no_truncate ON client_integrity_activation;
CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_activation FOR EACH STATEMENT EXECUTE FUNCTION ds2_audit_immutable();
-- The moment the guard was installed, per invariant, recorded ONCE and independently of account rows, so a first
-- run on a database with no accounts still fixes it. Account-less, so it is not audit-captured (audit events
-- belong to an account); it is append-only like the boundaries. The first run records now() (one value for the
-- whole statement); a database where an earlier version of this file already seeded boundaries keeps their
-- earliest time. Later runs insert nothing (ON CONFLICT DO NOTHING) and the rows can never be changed.
CREATE TABLE IF NOT EXISTS client_integrity_installation (
 code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{2,59}$'),
 installed_at timestamp NOT NULL
);
DROP TRIGGER IF EXISTS ds2_audit_immutable ON client_integrity_installation;
CREATE TRIGGER ds2_audit_immutable BEFORE UPDATE OR DELETE ON client_integrity_installation FOR EACH ROW EXECUTE FUNCTION ds2_audit_immutable();
DROP TRIGGER IF EXISTS ds2_audit_no_truncate ON client_integrity_installation;
CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_installation FOR EACH STATEMENT EXECUTE FUNCTION ds2_audit_immutable();
INSERT INTO client_integrity_installation(code,installed_at)
SELECT c.code,COALESCE((SELECT min(x.activated_at) FROM client_integrity_activation x WHERE x.code=c.code),now()::timestamp)
FROM (VALUES ('three_view_drift'),('unbilled_wrong_business_job'),('tracker_source_lost'),('statement_lines_mismatch')) AS c(code)
ON CONFLICT (code) DO NOTHING;
-- Seeded once per account and code: each account missing a boundary gets one, and an account that has one is
-- never touched (rows are immutable and the conflict is ignored). The time is the code's recorded installation
-- time, STABLE across runs whether or not any account existed on the first run. An account created after the
-- first run and seeded by a re-run therefore gets the original boundary, which precedes all of its data, so a
-- re-run can never exempt work or statements the guard already covered (until then the account had no row,
-- which means no boundary: all of its data counted).
INSERT INTO client_integrity_activation(account_id,code,activated_at)
SELECT a.account_id,c.code,c.installed_at
FROM accounts a
CROSS JOIN client_integrity_installation c
WHERE NOT EXISTS (SELECT FROM client_integrity_activation x WHERE x.account_id=a.account_id AND x.code=c.code)
ON CONFLICT (account_id,code,version) DO NOTHING;
