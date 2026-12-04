'use strict';
const dayjs = require('dayjs');

async function attachLateWork(db, accountId, rows, today) {
   if (!rows.length) return rows;
   const targets = rows.map(r => ({
      customer_id: r.customer_id, entity_id: r.billing_entity_id
   }));
   const result = await db.raw(`
      SELECT k.customer_id, k.entity_id, p.end_date::text AS last_through, count(t.transaction_id)::int AS count,
             coalesce(sum(t.total_transaction), 0) AS amount, min(t.transaction_date)::text AS oldest,
             d.draft_id
      FROM jsonb_to_recordset(?::jsonb) AS k(customer_id integer, entity_id integer)
      LEFT JOIN (
         SELECT DISTINCT ON (i.customer_id, i.billing_entity_id) i.customer_id, i.billing_entity_id, i.end_date
         FROM customer_invoices i
         WHERE i.account_id=? AND i.customer_id = ANY(?::int[])
           AND (i.parent_invoice_id IS NULL OR i.parent_invoice_id=i.customer_invoice_id)
         ORDER BY i.customer_id, i.billing_entity_id, i.invoice_date DESC, i.created_at DESC, i.customer_invoice_id DESC
      ) p ON p.customer_id=k.customer_id AND p.billing_entity_id=k.entity_id
      LEFT JOIN customer_transactions t ON t.account_id = ? AND t.customer_id = k.customer_id
         AND t.billing_entity_id IS NOT DISTINCT FROM k.entity_id
         AND t.customer_invoice_id IS NULL AND t.is_transaction_billable
         AND t.transaction_date <= p.end_date
      LEFT JOIN statement_drafts d ON d.account_id = ? AND d.customer_id = k.customer_id
         AND d.billing_entity_id = k.entity_id AND d.status IN ('prepared', 'approved')
      GROUP BY k.customer_id, k.entity_id, p.end_date, d.draft_id`, [JSON.stringify(targets), accountId, [...new Set(rows.map(r => r.customer_id))], accountId, accountId]);
   const key = (customer, entity) => customer + ':' + (entity || '');
   const byKey = new Map(result.rows.map(r => [key(r.customer_id, r.entity_id), r]));
   const threshold = dayjs(today).subtract(60, 'day').format('YYYY-MM-DD');
   return rows.map(row => {
      const stats = byKey.get(key(row.customer_id, row.billing_entity_id));
      return { ...row, lastWorkThrough: stats.last_through, lateCount: stats.count, lateAmount: Number(stats.amount), lateOldestDate: stats.oldest,
         lateAlert: Boolean(stats.oldest && stats.oldest < threshold), openDraftId: stats.draft_id };
   });
}
module.exports = { attachLateWork };
