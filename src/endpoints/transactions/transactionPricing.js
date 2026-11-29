const { DEFAULT_INCREMENT, billedHours, priceQuantity } = require('../../utils/timeAmounts');
const { normalizeTransactionType } = require('./transactionsObjects');

// Direct entry and tracker ingestion share this contract. Billing Review has
// its own explicit amount-override workflow for historical corrections.
const validateTransactionPrice = (transaction, incrementMinutes = DEFAULT_INCREMENT, stored) => {
   const time = normalizeTransactionType(transaction.transactionType) === 'Time';
   const hasMinutes = transaction.minutes != null && transaction.minutes !== '';
   const sameQuantity = stored && Number(stored.quantity) === Number(transaction.quantity);
   const durationQuantity = hasMinutes && (time || (transaction.timesheetEntryID != null &&
      Number(transaction.quantity) === billedHours(transaction.minutes, incrementMinutes)));
   const storedPrice = sameQuantity && stored.actual_duration_minutes != null &&
      Number(stored.actual_duration_minutes) === Number(transaction.minutes) &&
      Number(stored.unit_cost) === Number(transaction.unitCost) &&
      Number(stored.total_transaction) === Number(transaction.totalTransaction) &&
      stored.transaction_type?.toLowerCase() === 'time';
   const values = {};
   for (const key of ['quantity', 'unitCost', 'totalTransaction']) {
      const value = transaction[key];
      const n = Number(value);
      if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '' || !Number.isFinite(n) || n < 0 || n > 99999999.99) {
         throw new Error(`${key} must be a finite nonnegative number within the supported range.`);
      }
      const decimals = key === 'quantity' && (durationQuantity || sameQuantity) ? 4 : 2;
      if (n !== Number(n.toFixed(decimals))) throw new Error(`${key} supports at most ${decimals} decimal places.`);
      values[key] = n;
   }
   if (time && hasMinutes) {
      const minutes = Number(transaction.minutes);
      if (!['number', 'string'].includes(typeof transaction.minutes) || String(transaction.minutes).trim() === '' ||
          !Number.isFinite(minutes) || minutes < 0 || (!storedPrice && billedHours(minutes, incrementMinutes) !== values.quantity)) {
         throw new Error(`Time quantity must match the duration rounded up to ${incrementMinutes}-minute increments.`);
      }
   }
   const total = priceQuantity(values.quantity, values.unitCost);
   if (Math.abs(total - values.totalTransaction) > 0.000001) throw new Error('Transaction total must equal quantity times rate rounded to cents.');
   return { ...transaction, ...values, totalTransaction: total };
};

module.exports = { validateTransactionPrice };
