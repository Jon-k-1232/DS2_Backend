SELECT set_config('app.audit_source','migration/053.statement_drafts',true);
SELECT set_config('app.audit_reason','Freeze statement drafts for approval and issuance',true);

CREATE TABLE IF NOT EXISTS statement_drafts (
 draft_id serial PRIMARY KEY,
 account_id integer NOT NULL REFERENCES accounts(account_id),
 billing_entity_id integer NOT NULL,
 customer_id integer NOT NULL REFERENCES customers(customer_id),
 work_through_date date NOT NULL,
 transaction_ids integer[] NOT NULL,
 occurrence_ids integer[] NOT NULL DEFAULT '{}',
 ledger_fingerprint text NOT NULL,
 totals jsonb NOT NULL,
 status text NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','approved','sent','discarded')),
 prepared_by_user_id integer NOT NULL REFERENCES users(user_id),
 prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 approved_by_user_id integer REFERENCES users(user_id),
 approved_at timestamptz,
 sent_invoice_id integer UNIQUE REFERENCES customer_invoices(customer_invoice_id),
 discarded_reason text,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (account_id,billing_entity_id) REFERENCES billing_entities(account_id,billing_entity_id),
 CHECK ((approved_by_user_id IS NULL) = (approved_at IS NULL)),
 CHECK (status <> 'approved' OR approved_at IS NOT NULL),
 CHECK ((status = 'sent') = (sent_invoice_id IS NOT NULL)),
 CHECK ((status = 'discarded') = (discarded_reason IS NOT NULL)),
 CHECK (length(btrim(discarded_reason)) BETWEEN 1 AND 2000)
);
CREATE UNIQUE INDEX IF NOT EXISTS statement_drafts_open ON statement_drafts(account_id,billing_entity_id,customer_id)
 WHERE status IN ('prepared','approved');

CREATE OR REPLACE FUNCTION ds2_statement_draft_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  RAISE EXCEPTION 'Statement drafts cannot be deleted' USING ERRCODE='P0409';
 ELSIF TG_OP='INSERT' THEN
  IF NEW.status <> 'prepared' OR NOT EXISTS (SELECT FROM customers WHERE customer_id=NEW.customer_id AND account_id=NEW.account_id)
   OR NOT EXISTS (SELECT FROM users WHERE user_id=NEW.prepared_by_user_id AND account_id=NEW.account_id)
   OR cardinality(NEW.transaction_ids) <> (SELECT count(*) FROM customer_transactions t WHERE t.transaction_id=ANY(NEW.transaction_ids)
      AND t.customer_id=NEW.customer_id AND t.account_id=NEW.account_id AND t.customer_invoice_id IS NULL
      AND (t.transaction_date<=NEW.work_through_date OR EXISTS (
         SELECT FROM recurring_charge_occurrences o WHERE o.transaction_id=t.transaction_id AND o.occurrence_id=ANY(NEW.occurrence_ids)
            AND o.due_date=t.transaction_date AND o.due_date <= (NEW.totals->'preview'->>'billingDate')::date))
      AND ds2_effective_entity(t.account_id,'customer_transactions',t.transaction_id,t.billing_entity_id)=NEW.billing_entity_id)
   OR cardinality(NEW.occurrence_ids) <> (SELECT count(*) FROM recurring_charge_occurrences o WHERE o.occurrence_id=ANY(NEW.occurrence_ids)
      AND o.transaction_id=ANY(NEW.transaction_ids) AND o.account_id=NEW.account_id AND o.customer_id=NEW.customer_id
      AND o.billing_entity_id=NEW.billing_entity_id AND o.state='generated')
   OR EXISTS (SELECT FROM recurring_charge_occurrences o WHERE o.transaction_id=ANY(NEW.transaction_ids)
      AND NOT (o.occurrence_id=ANY(NEW.occurrence_ids))) THEN
   RAISE EXCEPTION 'Draft membership or ownership changed' USING ERRCODE='P0409';
  END IF;
 ELSE
  IF (to_jsonb(OLD)-ARRAY['status','approved_at','approved_by_user_id','sent_invoice_id','discarded_reason','updated_at'])
     IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','approved_at','approved_by_user_id','sent_invoice_id','discarded_reason','updated_at'])
     OR NOT ((OLD.status='prepared' AND NEW.status IN ('approved','sent','discarded'))
          OR (OLD.status='approved' AND NEW.status IN ('sent','discarded'))) THEN
   RAISE EXCEPTION 'Frozen draft or invalid transition' USING ERRCODE='P0409';
  END IF;
 END IF;
 IF NEW.approved_by_user_id IS NOT NULL AND NOT EXISTS (SELECT FROM users WHERE user_id=NEW.approved_by_user_id AND account_id=NEW.account_id)
    OR NEW.sent_invoice_id IS NOT NULL AND NOT EXISTS (SELECT FROM customer_invoices WHERE customer_invoice_id=NEW.sent_invoice_id
       AND account_id=NEW.account_id AND customer_id=NEW.customer_id AND billing_entity_id=NEW.billing_entity_id AND parent_invoice_id IS NULL) THEN
  RAISE EXCEPTION 'Draft approval or statement scope mismatch' USING ERRCODE='P0409';
 END IF;
 NEW.updated_at:=clock_timestamp();
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ds2_statement_draft_guard ON statement_drafts;
CREATE TRIGGER ds2_statement_draft_guard BEFORE INSERT OR UPDATE OR DELETE ON statement_drafts FOR EACH ROW EXECUTE FUNCTION ds2_statement_draft_guard();
DROP TRIGGER IF EXISTS ds2_audit_capture ON statement_drafts;
CREATE TRIGGER ds2_audit_capture AFTER INSERT OR UPDATE OR DELETE ON statement_drafts FOR EACH ROW EXECUTE FUNCTION ds2_capture_audit('draft_id');
DROP TRIGGER IF EXISTS ds2_audit_no_truncate ON statement_drafts;
CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON statement_drafts FOR EACH STATEMENT EXECUTE FUNCTION ds2_audit_immutable();
