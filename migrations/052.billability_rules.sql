-- Run in one transaction after 051. Starter values are a separate operation.
ALTER TABLE public.billing_entities
  ADD COLUMN IF NOT EXISTS bill_unlisted_work boolean NOT NULL DEFAULT true;

ALTER TABLE public.customer_job_categories
  ADD COLUMN IF NOT EXISTS billing_entity_id integer REFERENCES public.billing_entities(billing_entity_id);

CREATE TABLE IF NOT EXISTS public.billability_rules (
  rule_id serial PRIMARY KEY,
  account_id integer NOT NULL REFERENCES public.accounts(account_id),
  billing_entity_id integer NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('work_description', 'job_type', 'job_category')),
  subject_id integer NOT NULL,
  is_billable boolean NOT NULL,
  created_by_user_id integer,
  updated_by_user_id integer,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  FOREIGN KEY (account_id, billing_entity_id) REFERENCES public.billing_entities(account_id, billing_entity_id),
  UNIQUE (account_id, billing_entity_id, subject_kind, subject_id)
);

CREATE OR REPLACE FUNCTION public.ds2_check_billability_subject() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  CASE NEW.subject_kind
    WHEN 'work_description' THEN
      PERFORM 1 FROM customer_general_work_descriptions WHERE account_id=NEW.account_id
        AND general_work_description_id=NEW.subject_id FOR KEY SHARE;
    WHEN 'job_type' THEN
      PERFORM 1 FROM customer_job_types WHERE account_id=NEW.account_id
        AND job_type_id=NEW.subject_id FOR KEY SHARE;
    WHEN 'job_category' THEN
      PERFORM 1 FROM customer_job_categories WHERE account_id=NEW.account_id
        AND customer_job_category_id=NEW.subject_id FOR KEY SHARE;
    ELSE RAISE EXCEPTION 'Invalid rule subject kind.' USING ERRCODE='P0400';
  END CASE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Rule subject not found in this account.' USING ERRCODE='P0404';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.ds2_check_category_entity() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.billing_entity_id IS NOT NULL THEN
    PERFORM 1 FROM billing_entities WHERE account_id=NEW.account_id
      AND billing_entity_id=NEW.billing_entity_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Billing entity not found in this account.' USING ERRCODE='P0404';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ds2_billability_subject ON public.billability_rules;
CREATE TRIGGER ds2_billability_subject BEFORE INSERT OR UPDATE ON public.billability_rules
  FOR EACH ROW EXECUTE FUNCTION public.ds2_check_billability_subject();

DROP TRIGGER IF EXISTS ds2_category_entity ON public.customer_job_categories;
CREATE TRIGGER ds2_category_entity BEFORE INSERT OR UPDATE OF account_id,billing_entity_id ON public.customer_job_categories
  FOR EACH ROW EXECUTE FUNCTION public.ds2_check_category_entity();

DROP TRIGGER IF EXISTS ds2_audit_capture ON public.billability_rules;
CREATE TRIGGER ds2_audit_capture AFTER INSERT OR UPDATE OR DELETE ON public.billability_rules
  FOR EACH ROW EXECUTE FUNCTION public.ds2_capture_audit('rule_id');

DROP TRIGGER IF EXISTS ds2_audit_no_truncate ON public.billability_rules;
CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON public.billability_rules
  FOR EACH STATEMENT EXECUTE FUNCTION public.ds2_audit_immutable();
