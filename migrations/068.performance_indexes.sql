CREATE INDEX IF NOT EXISTS timesheet_entries_account_ai_attempted_idx
   ON public.timesheet_entries (account_id, ai_attempted_at)
   WHERE NOT is_deleted;

CREATE INDEX IF NOT EXISTS ai_suggestions_account_updated_idx
   ON public.ai_time_tracker_transaction_suggestions (account_id, updated_at);

CREATE INDEX IF NOT EXISTS audit_events_account_entity_history_idx
   ON public.audit_events (account_id, entity, entity_id, occurred_at, event_id);

CREATE INDEX IF NOT EXISTS audit_events_account_transaction_idx
   ON public.audit_events (account_id, transaction_id);

CREATE INDEX IF NOT EXISTS customer_invoices_account_latest_parent_idx
   ON public.customer_invoices (account_id, customer_id, invoice_date DESC, created_at DESC, customer_invoice_id DESC)
   WHERE parent_invoice_id IS NULL OR parent_invoice_id = customer_invoice_id;

CREATE INDEX IF NOT EXISTS customer_transactions_account_unbilled_idx
   ON public.customer_transactions (account_id, customer_id)
   WHERE customer_invoice_id IS NULL;
