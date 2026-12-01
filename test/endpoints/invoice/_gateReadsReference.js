'use strict';
// FROZEN reference: getPaymentsByCustomerID / getWriteOffsByCustomerID exactly as
// they were before the per-client OR chain became one gate relation
// (one OR-branch and one scalar subquery per client, no ORDER BY). Do not edit:
// it is the oracle that test/integration/scenario-gate-reads.integration.spec.js compares
// the production functions against.
const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');

const applyLastBillGate = (query, createdAtColumn, marker) => {
   if (!marker) return query;
   if (typeof marker === 'object' && !(marker instanceof Date) && marker.created_at) {
      if (marker.customer_invoice_id) {
         return query.andWhereRaw('?? > (SELECT ci_marker.created_at FROM customer_invoices ci_marker WHERE ci_marker.customer_invoice_id = ?)', [createdAtColumn, marker.customer_invoice_id]);
      }
      return query.andWhere(createdAtColumn, '>', marker.created_at);
   }
   if (typeof marker === 'object' && !(marker instanceof Date)) {
      return marker.invoice_date ? query.andWhere(createdAtColumn, '>=', marker.invoice_date) : query;
   }
   return query.andWhere(createdAtColumn, '>=', marker);
};
const hasLastBillGate = marker =>
   Boolean(marker) && !(typeof marker === 'object' && !(marker instanceof Date) && !marker.created_at && !marker.invoice_date);

const unbilledLinkedCharges = (db, accountID, customerIDs) => db('customer_payments as draw_payment')
   .where('draw_payment.account_id', accountID)
   .modify(q => { if (customerIDs.length) q.whereIn('draw_payment.customer_id', customerIDs); })
   .whereRaw("strpos(draw_payment.note, '[retainer_draw:') > 0")
   .joinRaw("CROSS JOIN LATERAL regexp_matches(draw_payment.note, ?, 'g') AS draw(marker)", [String.raw`\[retainer_draw:(-?[0-9]+)\]`])
   .join('customer_transactions as linked_charge', function () {
      this.on('linked_charge.account_id', 'draw_payment.account_id')
         .on('linked_charge.customer_id', 'draw_payment.customer_id')
         .on(db.raw('linked_charge.retainer_id::text = draw.marker[1]'));
   })
   .whereNull('linked_charge.customer_invoice_id')
   .whereNotNull('linked_charge.retainer_id');

const group = rows => rows.reduce((result, row) => {
   (result[row.customer_id] ||= []).push(row);
   return result;
}, {});

async function getPaymentsByCustomerID(db, accountID, customerIDs, lastBillDateLookup, options = {}) {
   const { restrictWork } = require('../../../src/endpoints/invoice/workPeriod');
   const work = { workThroughDate: options.billingDate || billingDateToday(), ...options };
   const chargeInPeriod = query => restrictWork(query, db, 'linked_charge', work);
   const linkedPaymentIDs = () => db('linked_charges as linked_charge').select('payment_id');
   const data = await db('customer_payments')
      .with('linked_charges', unbilledLinkedCharges(db, accountID, customerIDs)
         .select('draw_payment.payment_id', 'linked_charge.transaction_id', 'linked_charge.transaction_date'))
      .leftJoin('customer_invoices', 'customer_invoices.customer_invoice_id', '=', 'customer_payments.customer_invoice_id')
      .select('customer_payments.*', db.raw('customer_invoices.invoice_number'))
      .where({
         'customer_payments.account_id': accountID
      })
      .modify(q => { if (customerIDs.length) q.whereIn('customer_payments.customer_id', customerIDs); })
      .andWhere(builder => {
         customerIDs.forEach(id => {
            builder.orWhere(subQuery => {
               subQuery.where('customer_payments.customer_id', id);
               applyLastBillGate(subQuery, 'customer_payments.created_at', lastBillDateLookup[id]);
            });
         });
         if (customerIDs.some(id => hasLastBillGate(lastBillDateLookup[id]))) {
            builder.orWhere(deferred => deferred.whereNull('customer_payments.customer_invoice_id')
               .whereIn('customer_payments.payment_id', linkedPaymentIDs().where(chargeInPeriod)));
         }
      })
      .whereNotExists(linkedPaymentIDs()
         .whereColumn('linked_charge.payment_id', 'customer_payments.payment_id').whereNot(chargeInPeriod));
   return group(data);
}

async function getWriteOffsByCustomerID(db, accountID, customerIDs, lastBillDateLookup) {
   const data = await db('customer_writeoffs')
      .leftJoin('customer_invoices as linked_invoice', 'linked_invoice.customer_invoice_id', '=', 'customer_writeoffs.customer_invoice_id')
      .joinRaw(
         'LEFT JOIN customer_invoices AS linked_chain_root ON linked_chain_root.customer_invoice_id = COALESCE(linked_invoice.parent_invoice_id, linked_invoice.customer_invoice_id)'
      )
      .leftJoin('customer_jobs', 'customer_jobs.customer_job_id', '=', 'customer_writeoffs.customer_job_id')
      .leftJoin('customer_job_types', 'customer_job_types.job_type_id', '=', 'customer_jobs.job_type_id')
      .select('customer_writeoffs.*', 'customer_jobs.job_type_id', 'customer_job_types.job_description', db.raw('linked_chain_root.invoice_date as linked_chain_invoice_date'))
      .where({
         'customer_writeoffs.account_id': accountID
      })
      .andWhere(builder => {
         customerIDs.forEach(id => {
            builder.orWhere(subQuery => {
               subQuery.where('customer_writeoffs.customer_id', id);
               applyLastBillGate(subQuery, 'customer_writeoffs.created_at', lastBillDateLookup[id]);
            });
         });
      });
   return group(data);
}

module.exports = { getPaymentsByCustomerID, getWriteOffsByCustomerID };
