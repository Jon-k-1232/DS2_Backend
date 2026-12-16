'use strict';
const { ruleError } = require('../../payments/ledger-helpers');

const pick = (obj, fields) => Object.fromEntries(fields.split(' ').filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
function section(source, totals, rows, fields) {
   return { ...pick(source, totals), [rows]: source[rows].map(row => pick(row, fields)) };
}

// The approval copy retains only fields read by the PDF renderer and a digest of the logo.
function printable(d) {
   return {
      ...pick(d, 'customer_id billingDate workThroughDate dueDate invoiceNumber invoiceTotal preRetainerInvoiceTotal retainerAppliedToInvoice remainingRetainer heldCreditApplied heldCreditAvailable lateEntries correctionSummary logo_sha256'),
      accountBillingInformation: pick(d.accountBillingInformation,
         'account_name account_street account_city account_state account_zip account_phone account_email account_statement account_interest_statement'),
      customerContactInformation: pick(d.customerContactInformation, 'display_name business_name customer_name customer_street customer_city customer_state customer_zip customer_phone'),
      transactions: section(d.transactions, 'transactionsTotal', 'transactionRecords', 'jobID jobDescription jobTotal'),
      ...pick(d, 'paymentDisplay heldReceiptId'),
      payments: section(d.payments, 'paymentTotal paymentsReceivedTotal', 'paymentRecords',
         'payment_date invoice_number form_of_payment payment_reference_number payment_amount' + (d.paymentDisplay ? ' payment_id' : '')),
      writeOffs: section(d.writeOffs, 'writeOffTotal writeOffsListedTotal', 'writeOffRecords', 'transaction_type writeoff_reason writeoff_amount'),
      outstandingInvoices: section(d.outstandingInvoices, 'outstandingInvoiceTotal', 'outstandingInvoiceRecords', 'invoice_date invoice_number total_amount_due remaining_balance_on_invoice'),
      retainers: {
         ...section(d.retainers, 'retainerTotal', 'retainerRecords', 'type_of_hold starting_amount current_amount'),
         events: d.retainers.events.map(r => pick(r, 'event_date kind direction reason method reference amount available_after'))
      },
      receiptSummary: d.receiptSummary.map(r => pick(r, 'receipt_date receipt_id method reference amount'))
   };
}

function membership(work) {
   return { transactionIds: work.map(t => t.transaction_id),
      occurrenceIds: work.filter(t => t.recurring_occurrence_id != null).map(t => t.recurring_occurrence_id) };
}

const categories = ['payments', 'write-offs', 'statements', 'work', 'retainers', 'retainer events', 'receipts',
   'obligations', 'applications', 'credits', 'credit events', 'receipt events'];

function hashes(work) {
   return Object.fromEntries(work.map(t => [t.transaction_id, [t.work_hash, t.recurring_occurrence_id, t.occurrence_hash]]));
}

function assertFrozen(draft, work, fingerprint) {
   const changed = [];
   const current = hashes(work);
   for (const id of draft.transaction_ids) {
      const prior = draft.totals.lines[id];
      const now = current[id];
      if (!now || prior[0] !== now[0]) changed.push({ transactionId: id, change: now ? 'edited' : 'no longer selectable' });
      if (prior[1] != null && (!now || prior[1] !== now[1] || prior[2] !== now[2])) {
         changed.push({ occurrenceId: prior[1], change: 'changed or no longer selectable' });
      }
   }
   const before = draft.ledger_fingerprint.split('/');
   fingerprint.split('/').forEach((value, i) => {
      if (value !== before[i]) changed.push({ category: categories[i] });
   });
   if (changed.length) throw Object.assign(ruleError('Draft inputs changed. Discard and prepare it again.', 409), { changed });
}
module.exports = { printable, membership, hashes, assertFrozen };
