-- Historical report snapshots read only changes after the knowledge cutoff.
-- The entity-history index in 068 orders by record ID before occurred_at.
CREATE INDEX IF NOT EXISTS audit_events_account_entity_cutoff_idx
   ON public.audit_events (account_id, entity, occurred_at);

-- Match the literal marker prefilter before expanding any payment notes.
CREATE INDEX IF NOT EXISTS customer_payments_marked_draw_idx
   ON public.customer_payments (account_id, customer_id)
   WHERE strpos(note, '[retainer_draw:') > 0;
CREATE INDEX IF NOT EXISTS customer_transactions_unbilled_draw_idx
   ON public.customer_transactions (account_id, customer_id, (retainer_id::text))
   WHERE customer_invoice_id IS NULL AND retainer_id IS NOT NULL;

-- 043 already has a UNIQUE index on recurring_charge_occurrences(transaction_id).
CREATE INDEX IF NOT EXISTS customer_transactions_account_page_idx
   ON public.customer_transactions (account_id, created_at DESC, transaction_id DESC);

CREATE INDEX IF NOT EXISTS timesheet_entries_suggested_customer_idx
   ON public.timesheet_entries (account_id, suggested_customer_id);
CREATE INDEX IF NOT EXISTS ai_suggestions_suggested_customer_idx
   ON public.ai_time_tracker_transaction_suggestions (account_id, suggested_customer_id);
