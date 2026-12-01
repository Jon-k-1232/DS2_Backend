'use strict';
const obligationAging = require('./obligation-aging');

/**
 * Accounts Receivable aging, per (customer, business).
 *
 * Row membership, balances and age buckets come from the receivables subledger
 * (obligation-aging.js): a customer is listed when they owe on their newest
 * statement(s), hold unapplied receipt credit, or have an open obligation.
 * Buckets are TRUE aging: each open obligation is aged from its own statement
 * date (bucket_unknown = reconstructed legacy opening balance with no date).
 * total_outstanding agrees with Create Invoice and Account Audit (rolling
 * balance: newest chain's latest snapshot, same-day chains summed).
 * Inactive customers who still owe are included (is_customer_active flags them).
 *
 * This file only adds per-customer statement details (statement date and count,
 * last payment, work since last payment), read for the customers that have a row.
 */

// One row per customer with a nonzero newest statement balance. The ledger
// overrides balances and ages, but the current and historical projections have
// different metadata fields and property order in the serialized response.
const customerAgingCtes = `
         current_chains AS (
            -- Every parent dated on the customer's newest statement date, with
            -- the chain's LATEST snapshot remaining (parent row when no snapshots).
            SELECT sp.customer_id,
                   sp.statement_date,
                   COALESCE(latest_child.remaining_balance_on_invoice, sp.remaining_balance_on_invoice)::numeric AS remaining
            FROM (
               SELECT ci.customer_id,
                      ci.customer_invoice_id,
                      ci.invoice_date,
                      ci.remaining_balance_on_invoice,
                      MAX(ci.invoice_date) OVER (PARTITION BY ci.customer_id) AS statement_date
               FROM customer_invoices ci
               WHERE ci.account_id = :accountId
                 AND ci.parent_invoice_id IS NULL
                 AND ci.customer_id = ANY(CAST(:customerIds AS integer[]))
            ) sp
            LEFT JOIN LATERAL (
               SELECT ch.remaining_balance_on_invoice
               FROM customer_invoices ch
               WHERE ch.account_id = :accountId
                 AND ch.parent_invoice_id = sp.customer_invoice_id
               ORDER BY ch.created_at DESC, ch.customer_invoice_id DESC
               LIMIT 1
            ) latest_child ON true
            WHERE sp.invoice_date = sp.statement_date
         ),
         customer_balance AS (
            SELECT customer_id,
                   statement_date,
                   SUM(remaining) AS total_outstanding,
                   COUNT(*)::int AS statement_count,
                   EXTRACT(DAY FROM (NOW() - statement_date))::int AS days_old
            FROM current_chains
            GROUP BY customer_id, statement_date
            HAVING SUM(remaining) <> 0
         ),
         customer_aging AS (
            SELECT
               customer_id,
               total_outstanding,
               CASE WHEN days_old <= 30 THEN total_outstanding ELSE 0 END AS bucket_0_30,
               CASE WHEN days_old BETWEEN 31 AND 60 THEN total_outstanding ELSE 0 END AS bucket_31_60,
               CASE WHEN days_old BETWEEN 61 AND 90 THEN total_outstanding ELSE 0 END AS bucket_61_90,
               CASE WHEN days_old > 90 THEN total_outstanding ELSE 0 END AS bucket_over_90,
               days_old AS oldest_days,
               statement_date,
               statement_count
            FROM customer_balance
         )`;

async function readStatementDetails(db, accountId, { customerIds, entity, cutoff }) {
   const visible = (date, saved = 'created_at') => cutoff
      ? `AND ${date} <= :asOf AND ${saved} <= :recordedThrough`
      : '';
   const lastPaymentCte = `last_payment AS (
         SELECT DISTINCT ON (customer_id)
            customer_id,
            payment_date,
            ABS(payment_amount) AS payment_amount
         FROM customer_payments
         WHERE account_id = :accountId AND customer_id = ANY(CAST(:customerIds AS integer[]))
           ${visible('payment_date')}
         ORDER BY customer_id, payment_date DESC, payment_id DESC
      )`;
   const workSincePayment = `EXISTS (
            SELECT 1 FROM customer_transactions ct
            WHERE ct.customer_id = c.customer_id
              AND ct.account_id = :accountId
              AND ct.is_transaction_billable = true
              ${visible('ct.transaction_date', 'ct.created_at')}
              AND (lp.payment_date IS NULL OR ct.transaction_date > lp.payment_date)
         )`;

   // Historical row membership, balances and ages come from the obligation
   // ledger. A customer may owe money then even if their balance is zero now.
   if (cutoff) {
      return db.raw(`
         WITH ${lastPaymentCte},
         statements AS (
            SELECT DISTINCT ON (customer_id) customer_id, invoice_date, COUNT(*)::int AS statement_count
            FROM customer_invoices
            WHERE account_id = :accountId AND customer_id = ANY(CAST(:customerIds AS integer[])) AND parent_invoice_id IS NULL
              ${visible('invoice_date')}
            GROUP BY customer_id, invoice_date
            ORDER BY customer_id, invoice_date DESC
         )
         SELECT c.customer_id, c.is_commercial_customer,
                s.invoice_date AS statement_date, s.invoice_date AS most_recent_invoice_date,
                COALESCE(s.statement_count, 0) AS statement_count,
                lp.payment_date AS last_payment_date, lp.payment_amount::float8 AS last_payment_amount,
                ${workSincePayment} AS has_work_since_last_payment
         FROM customers c
         LEFT JOIN statements s ON s.customer_id = c.customer_id
         LEFT JOIN last_payment lp ON lp.customer_id = c.customer_id
         WHERE c.account_id = :accountId AND c.customer_id = ANY(CAST(:customerIds AS integer[]))
      `, { accountId, customerIds, ...cutoff });
   }
   const dataSql = `
      WITH ${customerAgingCtes},
      billed_charges AS (
         -- Billed billable charges, newest first, with the running total of
         -- this charge and every newer one (FIFO walk for the real age).
         SELECT ct.customer_id,
                ct.transaction_date,
                ct.total_transaction::numeric AS amount,
                SUM(ct.total_transaction::numeric) OVER (
                   PARTITION BY ct.customer_id
                   ORDER BY ct.transaction_date DESC, ct.transaction_id DESC
                   ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS this_and_newer
         FROM customer_transactions ct
         JOIN customer_aging ca0 ON ca0.customer_id = ct.customer_id
         WHERE ct.account_id = :accountId
           AND ct.customer_invoice_id IS NOT NULL
           AND ct.is_transaction_billable = true
           AND ct.total_transaction > 0
      ),
      oldest_open AS (
         -- A charge is still (partly) unpaid under FIFO when the charges
         -- newer than it do not yet cover the outstanding balance.
         SELECT bc.customer_id, MIN(bc.transaction_date) AS oldest_open_charge_date
         FROM billed_charges bc
         JOIN customer_aging ca1 ON ca1.customer_id = bc.customer_id
         WHERE bc.this_and_newer - bc.amount < ca1.total_outstanding
         GROUP BY bc.customer_id
      ),
      ${lastPaymentCte}
      SELECT
         c.customer_id,
         c.display_name,
         c.business_name,
         c.customer_name,
         c.is_commercial_customer,
         c.is_customer_active,
         ca.total_outstanding::numeric AS total_outstanding,
         ca.bucket_0_30::numeric AS bucket_0_30,
         ca.bucket_31_60::numeric AS bucket_31_60,
         ca.bucket_61_90::numeric AS bucket_61_90,
         ca.bucket_over_90::numeric AS bucket_over_90,
         ca.oldest_days,
         ca.statement_date AS most_recent_invoice_date,
         ca.statement_date,
         ca.statement_count,
         oo.oldest_open_charge_date,
         CASE WHEN oo.oldest_open_charge_date IS NULL THEN NULL
              ELSE EXTRACT(DAY FROM (NOW() - oo.oldest_open_charge_date))::int
         END AS oldest_open_charge_days,
         lp.payment_date AS last_payment_date,
         lp.payment_amount AS last_payment_amount,
         ${workSincePayment} AS has_work_since_last_payment
      FROM customers c
      JOIN customer_aging ca ON ca.customer_id = c.customer_id
      LEFT JOIN oldest_open oo ON oo.customer_id = c.customer_id
      LEFT JOIN last_payment lp ON lp.customer_id = c.customer_id
      WHERE c.account_id = :accountId
   `;

   const dataResult = await db.raw(dataSql, { accountId, customerIds });
   const rows = dataResult.rows.map(r => ({
      ...r,
      billing_entity_id: entity.billing_entity_id,
      billing_entity_name: entity.name,
      entity_key: `${r.customer_id}:${entity.billing_entity_id}`,
      total_outstanding: Number(r.total_outstanding || 0),
      bucket_0_30: Number(r.bucket_0_30 || 0),
      bucket_31_60: Number(r.bucket_31_60 || 0),
      bucket_61_90: Number(r.bucket_61_90 || 0),
      bucket_over_90: Number(r.bucket_over_90 || 0),
      statement_count: Number(r.statement_count || 0),
      last_payment_amount: r.last_payment_amount == null ? null : Number(r.last_payment_amount)
   }));
   return { rows };
}

module.exports = {
   getAging: (db, accountId, options = {}) => obligationAging.getAging(db, accountId, options, readStatementDetails)
};
