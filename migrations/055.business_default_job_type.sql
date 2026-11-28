-- Optional default job type per billing business (2026-11-28, Trello #39).
-- Tracker work for a business that has NO job for the client (open or completed)
-- gets a job of this type created automatically, instead of being held. Unset
-- (NULL) keeps the hold. Idempotent; billing_entities changes are already captured
-- by the account-locked audit chain.
ALTER TABLE public.billing_entities
  ADD COLUMN IF NOT EXISTS default_job_type_id integer
  REFERENCES public.customer_job_types(job_type_id) ON DELETE SET NULL;

-- Same account, and the type's category is not owned by another business.
CREATE OR REPLACE FUNCTION public.ds2_check_entity_default_job_type() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF NEW.default_job_type_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.default_job_type_id IS DISTINCT FROM OLD.default_job_type_id) THEN
    PERFORM 1 FROM customer_job_types t
      LEFT JOIN customer_job_categories c
        ON c.account_id = t.account_id AND c.customer_job_category_id = t.customer_job_category_id
      WHERE t.account_id = NEW.account_id AND t.job_type_id = NEW.default_job_type_id
        AND (c.billing_entity_id IS NULL OR c.billing_entity_id = NEW.billing_entity_id)
      FOR KEY SHARE OF t;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Default job type must belong to this account and not to another business.' USING ERRCODE = 'P0400';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ds2_entity_default_job_type ON public.billing_entities;
CREATE TRIGGER ds2_entity_default_job_type BEFORE INSERT OR UPDATE OF default_job_type_id ON public.billing_entities
  FOR EACH ROW EXECUTE FUNCTION public.ds2_check_entity_default_job_type();
