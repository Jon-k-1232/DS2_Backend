-- Match the canonical ID text embedded in payment notes.
CREATE INDEX IF NOT EXISTS idx_customer_transactions_unbilled_draw
   ON customer_transactions (account_id, customer_id, (retainer_id::text))
   WHERE customer_invoice_id IS NULL AND retainer_id IS NOT NULL;
