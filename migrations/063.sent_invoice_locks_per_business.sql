-- a2b-D6(b): sent-invoice locks are per business. Replaces ds2_locked_invoice (029) in place;
-- every trigger and reader that calls it keeps its definition. No row is written or changed.
-- A statement membership locks a record only when the record belongs to the business that
-- issued the statement. Before captureIssue was scoped, a statement captured without a
-- business selection froze the client's rows in every business, so business 2 could not
-- stamp its own payment while finalizing ("locked: part of sent invoice <business 1 number>").
-- Such memberships stay as immutable issue evidence; they just no longer lock another
-- business's record. The record's business is the one in its membership snapshot (the row
-- as the issuer saw it, including a reviewed opening slice), else the live row, resolved
-- through ds2_effective_entity. When either business is unknown the membership still
-- locks (conservative), as before. The legacy artifact rule below is unchanged from 029.
-- Plain SQL, idempotent (CREATE OR REPLACE). Apply by hand after 062:
--   psql -X -1 -v ON_ERROR_STOP=1 -f migrations/063.sent_invoice_locks_per_business.sql
CREATE OR REPLACE FUNCTION ds2_locked_invoice(t text, rid integer, aid integer)
RETURNS text LANGUAGE plpgsql STABLE SET search_path=public,pg_temp AS $$
DECLARE n text; r jsonb; key text;
BEGIN
 key := CASE t WHEN 'customer_invoices' THEN 'customer_invoice_id' WHEN 'customer_transactions' THEN 'transaction_id'
 WHEN 'customer_payments' THEN 'payment_id' WHEN 'customer_writeoffs' THEN 'writeoff_id'
 WHEN 'customer_retainers_and_prepayments' THEN 'retainer_id' ELSE NULL END;
 IF key IS NOT NULL THEN
  EXECUTE format('SELECT to_jsonb(r) FROM %I r WHERE account_id=$1 AND %I=$2',t,key) INTO r USING aid,rid;
 END IF;
 SELECT x.invoice_number INTO n FROM (
  SELECT i.invoice_number,i.issued_at,m.invoice_id,
   ds2_effective_entity(aid,t,rid,COALESCE((m.snapshot->>'billing_entity_id')::integer,(r->>'billing_entity_id')::integer)) AS record_entity,
   COALESCE(ds2_effective_entity(i.account_id,'invoice_issues',i.invoice_id,i.billing_entity_id),
    (SELECT ds2_effective_entity(p.account_id,'customer_invoices',p.customer_invoice_id,p.billing_entity_id) FROM customer_invoices p WHERE p.account_id=i.account_id AND p.customer_invoice_id=i.invoice_id)) AS issuer_entity
  FROM invoice_statement_members m JOIN invoice_issues i USING(account_id,invoice_id)
  WHERE m.account_id=aid AND m.table_name=t AND m.record_id=rid
 ) x
 WHERE x.record_entity IS NULL OR x.issuer_entity IS NULL OR x.record_entity=x.issuer_entity
 ORDER BY x.issued_at,x.invoice_id LIMIT 1;
 IF n IS NOT NULL THEN RETURN n; END IF;
 IF key IS NULL OR r IS NULL THEN RETURN NULL; END IF;
 SELECT p.invoice_number INTO n FROM customer_invoices p, invoice_lock_policy policy
 WHERE p.account_id=aid AND p.customer_id=(r->>'customer_id')::integer AND p.parent_invoice_id IS NULL
 AND p.created_at < policy.legacy_before AND NULLIF(p.invoice_file_location,'') IS NOT NULL
 AND ds2_effective_entity(p.account_id,'customer_invoices',p.customer_invoice_id,p.billing_entity_id) IS NOT DISTINCT FROM ds2_effective_entity(aid,t,rid,(r->>'billing_entity_id')::integer)
 AND ((t='customer_invoices' AND p.customer_invoice_id=rid)
 OR (t IN ('customer_transactions','customer_payments','customer_writeoffs') AND p.customer_invoice_id=(r->>'customer_invoice_id')::integer)
 OR (t <> 'customer_transactions' AND (r->>'created_at')::timestamp <= p.created_at))
 ORDER BY p.created_at,p.customer_invoice_id LIMIT 1;
 RETURN n;
END $$;
