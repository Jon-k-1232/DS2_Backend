-- In production, apply each CREATE INDEX with CREATE INDEX CONCURRENTLY
-- outside a transaction so writers can continue during the build.
-- Migration 069 already covers both (account_id, suggested_customer_id) lookups.

-- Client-owned IDs used to locate invoice and duplicate evidence.
CREATE INDEX IF NOT EXISTS invoice_issues_account_customer_idx
   ON public.invoice_issues (account_id, customer_id) INCLUDE (invoice_id);
CREATE INDEX IF NOT EXISTS duplicate_flags_account_customer_idx
   ON public.duplicate_flags (account_id, customer_id) INCLUDE (duplicate_id);

-- The other invoice children and duplicate_history already index their parent.
CREATE INDEX IF NOT EXISTS invoice_history_account_invoice_idx
   ON public.invoice_history (account_id, invoice_id);
CREATE INDEX IF NOT EXISTS invoice_exception_payments_account_invoice_idx
   ON public.invoice_exception_payments (account_id, invoice_id);

-- Remaining snapshot sources without an index leading with the client scope.
CREATE INDEX IF NOT EXISTS legacy_financial_entity_attributions_account_customer_idx
   ON public.legacy_financial_entity_attributions (account_id, customer_id);
CREATE INDEX IF NOT EXISTS legacy_billing_scopes_account_customer_idx
   ON public.legacy_billing_scopes (account_id, customer_id);
CREATE INDEX IF NOT EXISTS legacy_work_cost_estimates_account_customer_idx
   ON public.legacy_work_cost_estimates (account_id, customer_id);
CREATE INDEX IF NOT EXISTS ledger_normalization_log_account_customer_idx
   ON public.ledger_normalization_log (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_entity_reviews_account_customer_idx
   ON public.billing_entity_reviews (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_entity_resolutions_account_customer_idx
   ON public.billing_entity_resolutions (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_cutover_allocations_account_customer_idx
   ON public.billing_cutover_allocations (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_cutover_allocation_links_account_customer_idx
   ON public.billing_cutover_allocation_links (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_cutover_positions_account_customer_idx
   ON public.billing_cutover_positions (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_cutover_links_account_customer_idx
   ON public.billing_cutover_links (account_id, customer_id);
CREATE INDEX IF NOT EXISTS billing_credit_transfers_account_customer_idx
   ON public.billing_credit_transfers (account_id, customer_id);
CREATE INDEX IF NOT EXISTS financial_requests_account_customer_idx
   ON public.financial_requests (account_id, customer_id);
CREATE INDEX IF NOT EXISTS customer_information_account_customer_idx
   ON public.customer_information (account_id, customer_id);
CREATE INDEX IF NOT EXISTS customer_quotes_account_customer_idx
   ON public.customer_quotes (account_id, customer_id);
CREATE INDEX IF NOT EXISTS recurring_customers_account_customer_idx
   ON public.recurring_customers (account_id, customer_id);
