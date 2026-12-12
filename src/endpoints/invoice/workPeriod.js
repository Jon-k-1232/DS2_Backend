'use strict';
const { billingDateToday } = require('./billingDate');
const { ruleError } = require('../payments/ledger-helpers');

function workPeriod(value, billingDate = billingDateToday()) {
   if (value === undefined) return { workThroughDate: billingDate, billingDate };
   const stamp = typeof value === 'string' ? Date.parse(value + 'T00:00:00Z') : NaN;
   if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== value ||
       value < '0001-01-01' || value > billingDate) {
      throw ruleError('workThroughDate must be a valid YYYY-MM-DD on or before the billing date.', 400);
   }
   return { workThroughDate: value, billingDate };
}

// Apply the same cutoff to unbilled work, linked payments and the ledger fingerprint.
function restrictWork(query, db, alias, options) {
   const occurrences = () => db('recurring_charge_occurrences as o').select(db.raw('1'))
      .whereRaw('o.transaction_id = ??', [alias + '.transaction_id']);
   const date = alias + '.transaction_date';
   if (options.billingDate && options.workThroughDate < options.billingDate) {
      query.where(date, '<=', options.billingDate)
         .where(q => q.where(date, '<=', options.workThroughDate).orWhereExists(occurrences()));
   } else {
      query.where(date, '<=', options.workThroughDate);
   }
   if (options.allowList) {
      const { transactionIds, occurrenceIds } = options.allowList;
      query.whereIn(alias + '.transaction_id', transactionIds)
         .whereNotExists(occurrences().whereNotIn('o.occurrence_id', occurrenceIds));
   }
}

module.exports = { workPeriod, restrictWork };
