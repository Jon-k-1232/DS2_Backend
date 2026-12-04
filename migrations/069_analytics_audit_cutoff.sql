-- Historical report snapshots read only changes after the knowledge cutoff.
-- The entity-history index in 068 orders by record ID before occurred_at.
CREATE INDEX IF NOT EXISTS audit_events_account_entity_cutoff_idx
   ON public.audit_events (account_id, entity, occurred_at);
