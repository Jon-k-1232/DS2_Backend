'use strict';
const { billingDateToday } = require('./billingDate');
const { restrictWork } = require('./workPeriod');

// Eligibility and pricing attribute work to the transaction's customer. A
// legacy job can belong to a peer, and a recurring fee can have no job.
function getUnbilledWorkQuery(db, accountID, options = {}) {
   return db('customer_transactions')
      .leftJoin('customer_jobs', 'customer_jobs.customer_job_id', '=', 'customer_transactions.customer_job_id')
      .leftJoin('customer_job_types', 'customer_job_types.job_type_id', '=', 'customer_jobs.job_type_id')
      .leftJoin('recurring_charge_occurrences as occurrence', 'occurrence.transaction_id', 'customer_transactions.transaction_id')
      .where(q => q.whereNull('occurrence.occurrence_id').orWhereNot('occurrence.state', 'skipped'))
      .where(q => q.where(job => job.whereNotNull('customer_jobs.customer_job_id').whereNotNull('customer_job_types.job_type_id'))
         .orWhereNotNull('occurrence.occurrence_id'))
      .where('customer_transactions.account_id', accountID)
      .whereNull('customer_transactions.customer_invoice_id')
      .modify(restrictWork, db, 'customer_transactions', {
         workThroughDate: options.billingDate || billingDateToday(), ...options
      });
}

/**
 * Match every literal draw marker in the batch's notes. Compare as text so a
 * padded or oversized number in a free-form note cannot alias an ID or throw.
 * Keep every matching charge: one outside the period vetoes the payment even
 * when another charge in the same note qualifies.
 */
const unbilledLinkedCharges = (db, accountID, customerIDs) => {
   const restrictCustomers = (q, column) => {
      if (customerIDs.length) q.whereIn(column, customerIDs);
   };
   const drawMarkers = db('customer_payments as draw_payment')
      .select('payment_id', 'account_id', 'customer_id')
      .select(db.raw("(regexp_matches(draw_payment.note, ?, 'g'))[1] AS draw_id", [String.raw`\[retainer_draw:(-?[0-9]+)\]`]))
      .where('draw_payment.account_id', accountID)
      .modify(restrictCustomers, 'draw_payment.customer_id')
      .whereRaw("strpos(draw_payment.note, '[retainer_draw:') > 0");

   // Expand each filtered note once before joining work. Materializing only
   // IDs prevents a join plan from rerunning the regex for each charge.
   // An empty ID list means all customers in this account (eligibility grid).
   return db('draw_markers as draw_payment')
      .withMaterialized('draw_markers', drawMarkers)
      .join('customer_transactions as linked_charge', function () {
         this.on('linked_charge.account_id', 'draw_payment.account_id')
            .on('linked_charge.customer_id', 'draw_payment.customer_id')
            .on(db.raw('linked_charge.retainer_id::text = draw_payment.draw_id'));
      })
      .where('linked_charge.account_id', accountID)
      .modify(restrictCustomers, 'linked_charge.customer_id')
      .whereNull('linked_charge.customer_invoice_id')
      .whereNotNull('linked_charge.retainer_id');
};

// Eligibility and pricing must test every still-unbilled charge linked to the payment.
const paymentWorkPeriod = (db, accountID, customerIDs, options) => {
   const work = { workThroughDate: options.billingDate || billingDateToday(), ...options };
   const inPeriod = query => restrictWork(query, db, 'linked_charge', work);
   const paymentIDs = () => db('linked_charges as linked_charge').select('payment_id');
   return {
      linkedCharges: unbilledLinkedCharges(db, accountID, customerIDs)
         .select('draw_payment.payment_id', 'linked_charge.transaction_id', 'linked_charge.transaction_date'),
      inPeriodPayments: paymentIDs().where(inPeriod),
      deferredCharges: paymentIDs().whereColumn('linked_charge.payment_id', 'customer_payments.payment_id').whereNot(inPeriod)
   };
};

module.exports = { getUnbilledWorkQuery, paymentWorkPeriod, unbilledLinkedCharges };
