-- Read-only psql benchmark for Create Invoice (no frozen draft allow-list).
-- On the test database, supply the same eligible customer IDs and dates as the run:
-- psql -v account_id=1 -v customer_ids=7,8,9 -v billing_date=2026-12-31 \
--      -v work_through_date=2026-12-31 -f scripts/perf/explain-retainer-payment-gate.sql
\set ON_ERROR_STOP on

-- Expand the engine's actual per-customer statement branches outside the timed query.
WITH batch AS (
   SELECT DISTINCT unnest(string_to_array(:'customer_ids', ',')::integer[]) AS customer_id
), markers AS (
   SELECT DISTINCT ON (i.customer_id) i.customer_id, i.customer_invoice_id, i.invoice_date, i.created_at
   FROM customer_invoices i JOIN batch USING (customer_id)
   WHERE i.account_id = :'account_id'::integer
     AND (i.parent_invoice_id IS NULL OR i.parent_invoice_id = i.customer_invoice_id)
   ORDER BY i.customer_id, i.invoice_date DESC, i.created_at DESC, i.customer_invoice_id DESC
)
SELECT string_agg(b.customer_id::text, ',' ORDER BY b.customer_id) AS ids,
       string_agg(format('(p.customer_id = %s%s)', b.customer_id,
          CASE WHEN m.created_at IS NOT NULL THEN format(
             ' AND p.created_at > (SELECT created_at FROM customer_invoices WHERE customer_invoice_id = %s)', m.customer_invoice_id)
          WHEN m.invoice_date IS NOT NULL THEN format(' AND p.created_at >= %L', m.invoice_date)
          ELSE '' END), ' OR ' ORDER BY b.customer_id) AS statement_gate,
       bool_or(m.created_at IS NOT NULL OR m.invoice_date IS NOT NULL) AS any_marker
FROM batch b LEFT JOIN markers m USING (customer_id)
\gset

SELECT CASE WHEN :'work_through_date'::date < :'billing_date'::date THEN format(
          'lc.transaction_date <= %L AND (lc.transaction_date <= %L OR EXISTS
             (SELECT 1 FROM recurring_charge_occurrences o WHERE o.transaction_id = lc.transaction_id))',
          :'billing_date'::date, :'work_through_date'::date)
       ELSE format('lc.transaction_date <= %L', :'work_through_date'::date) END AS in_period
\gset

EXPLAIN (ANALYZE, BUFFERS)
WITH linked_charges AS (
   SELECT dp.payment_id, t.transaction_id, t.transaction_date
   FROM customer_payments dp
   CROSS JOIN LATERAL regexp_matches(dp.note, '\[retainer_draw:(-?[0-9]+)\]', 'g') AS draw(marker)
   JOIN customer_transactions t ON t.account_id = dp.account_id AND t.customer_id = dp.customer_id
      AND t.retainer_id::text = draw.marker[1]
   WHERE dp.account_id = :'account_id'::integer AND dp.customer_id IN (:ids)
     AND strpos(dp.note, '[retainer_draw:') > 0
     AND t.customer_invoice_id IS NULL AND t.retainer_id IS NOT NULL
)
SELECT p.*, i.invoice_number
FROM customer_payments p LEFT JOIN customer_invoices i ON i.customer_invoice_id = p.customer_invoice_id
WHERE p.account_id = :'account_id'::integer AND p.customer_id IN (:ids)
  AND (:statement_gate
\if :any_marker
       OR (p.customer_invoice_id IS NULL AND p.payment_id IN
           (SELECT lc.payment_id FROM linked_charges lc WHERE :in_period))
\endif
      )
  AND NOT EXISTS (SELECT 1 FROM linked_charges lc WHERE lc.payment_id = p.payment_id AND NOT (:in_period));
