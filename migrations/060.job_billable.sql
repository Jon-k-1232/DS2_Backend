ALTER TABLE public.customer_jobs
   ADD COLUMN IF NOT EXISTS is_billable boolean NOT NULL DEFAULT true;

-- Keep the column positions and entity attribution of the two views from 049.
-- The existing ds2_audit_capture trigger records the whole job row as JSONB.
DO $$
DECLARE cols text;
BEGIN
   SELECT string_agg(format('r.%I', column_name), ', ' ORDER BY ordinal_position)
     INTO cols FROM information_schema.columns
     WHERE table_schema = 'billing_scope' AND table_name = 'customer_jobs'
       AND column_name NOT IN ('billing_entity_id', 'is_billable');

   EXECUTE format($view$
      CREATE OR REPLACE VIEW billing_scope.customer_jobs AS
      SELECT %s, public.ds2_effective_entity(r.account_id, 'customer_jobs', r.customer_job_id, r.billing_entity_id) AS billing_entity_id,
             r.is_billable
      FROM public.customer_jobs r
      WHERE NULLIF(current_setting('app.billing_entity_id', true), '') IS NULL OR r.billing_entity_id IS NULL
         OR public.ds2_effective_entity(r.account_id, 'customer_jobs', r.customer_job_id, r.billing_entity_id)
            = NULLIF(current_setting('app.billing_entity_id', true), '')::integer
   $view$, cols);

   EXECUTE format($view$
      CREATE OR REPLACE VIEW billing_reads.customer_jobs AS
      SELECT %s, COALESCE(r.billing_entity_id, ls.billing_entity_id, la.billing_entity_id, br.billing_entity_id) AS billing_entity_id,
             r.is_billable
      FROM public.customer_jobs r
      LEFT JOIN public.legacy_billing_scopes ls ON ls.account_id=r.account_id AND ls.table_name='customer_jobs' AND ls.record_id=r.customer_job_id
      LEFT JOIN public.legacy_financial_entity_attributions la ON la.account_id=r.account_id AND la.table_name='customer_jobs' AND la.record_id=r.customer_job_id
      LEFT JOIN public.billing_entity_reviews rv ON rv.account_id=r.account_id AND rv.table_name='customer_jobs' AND rv.record_id=r.customer_job_id
      LEFT JOIN public.billing_entity_resolutions br ON br.account_id=rv.account_id AND br.review_id=rv.review_id
      WHERE NULLIF(current_setting('app.billing_entity_id', true), '') IS NULL OR r.billing_entity_id IS NULL
         OR COALESCE(r.billing_entity_id, ls.billing_entity_id, la.billing_entity_id, br.billing_entity_id)
            = NULLIF(current_setting('app.billing_entity_id', true), '')::integer
   $view$, cols);
END $$;
