-- In production build this index with CREATE INDEX CONCURRENTLY IF NOT EXISTS
-- outside a transaction to allow writes during the build.
-- attachLateWork counts and sums unbilled billable work up to each client's
-- last statement end date. Migration 068 indexes the client but not the date.
CREATE INDEX IF NOT EXISTS customer_transactions_late_billable_idx
   ON public.customer_transactions (account_id, customer_id, transaction_date)
   WHERE customer_invoice_id IS NULL AND is_transaction_billable;
