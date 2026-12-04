'use strict';
// A synthetic large client for scale tests: 20,000 transactions, 240 monthly statements, ~1,000 payments, 200 job
// write-offs, built so the right answers are known by construction (see EXPECTED). Deterministic: no randomness and no
// clock reads, so two builds are identical.
//
//   - Statement i bills the previous month's 80 lines: 72 billable at $50 (every 10th line is not billable) = $3,600.
//   - Every statement but the newest is paid by four $900 payments; each payment creates a child snapshot. The four
//     snapshots of a chain share one millisecond and are ordered only by their microsecond created_at_exact; their ids
//     run in REVERSE creation order, so a sort that lost microsecond precision (or fell back to ids) would read the
//     wrong latest snapshot and the balances below would break.
//   - The newest statement (2026-01-01) has two payments: $1,800 remains.
//   - 800 unbilled billable lines ($50, 0.5 h each) are dated in January and February 2026; the first 300 carry a rule
//     reason (unbilled_not_billable_type). Every 200th billed line names a different tax year than its job (wrong_year_job).
//   - 50 unlinked $10 payments are entered after the newest statement ($500 of next-bill payments).
//   - 200 job write-offs of $5 were entered before the newest statement (already reflected; not pending).

const MONTHS = 240, LINES_PER_MONTH = 80, UNBILLED = 800, RULE_LINES = 300, UNLINKED = 50, WRITEOFFS = 200;
const ACCOUNT = 9001, CUSTOMER = 6, ENTITY = 1, JOB = 3;
const pad = n => String(n).padStart(2, '0');
const monthStart = i => { const y = 2006 + Math.floor(i / 12), m = (i % 12) + 1; return `${y}-${pad(m)}-01`; };
const monthEnd = i => { const [y, m] = monthStart(i).split('-').map(Number); const last = new Date(Date.UTC(y, m, 0)).getUTCDate(); return `${y}-${pad(m)}-${pad(last)}`; };
const plusDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const EXPECTED = Object.freeze({
   transactions: MONTHS * LINES_PER_MONTH + UNBILLED,
   statements: MONTHS,
   outstanding: 1800,
   unbilledLines: UNBILLED,
   unbilledAmount: UNBILLED * 50,
   unbilledHours: UNBILLED * 0.5,
   unbilledPayments: UNLINKED * 10,
   auditBalance: 1800 + UNBILLED * 50 - UNLINKED * 10,
   ruleLines: RULE_LINES,
   wrongYearLines: (MONTHS * LINES_PER_MONTH) / 200,
   payments: (MONTHS - 1) * 4 + 2 + UNLINKED,
   writeoffs: WRITEOFFS,
   // Every billable charge less every payment and write-off (the transaction-based ledger's final running balance).
   ledgerFinal: 1800 + UNBILLED * 50 - UNLINKED * 10 - WRITEOFFS * 5
});

function build() {
   const invoices = [], payments = [], writeoffs = [], transactions = [], lines = [], statements = [];
   let transactionId = 1, paymentId = 1, snapshotId = 1000000;
   const line = (t, extra) => lines.push({ transaction_id: t.transaction_id, customer_id: CUSTOMER, entity_id: ENTITY, customer_invoice_id: t.customer_invoice_id,
      is_transaction_billable: t.is_transaction_billable, total_transaction: t.total_transaction, quantity: '0.50', transaction_type: 'time',
      transaction_date: t.transaction_date, notes: '', customer_job_id: JOB, job_entity_id: ENTITY, category_entity_id: ENTITY, job_label: 'Monthly bookkeeping',
      rule_reasons: [], tracker_reasons: [], source_timesheet_entry_id: null, tracker_link_entry_ids: null, after_branch: null, in_period: true, ...extra });
   const work = (date, invoiceId, billable) => {
      const t = { transaction_id: transactionId++, customer_id: CUSTOMER, customer_job_id: JOB, customer_invoice_id: invoiceId, billing_entity_id: ENTITY, retainer_id: null,
         transaction_date: date, transaction_day: date, is_transaction_billable: billable, total_transaction: '50.00', recurring_occurrence_id: null, billable_on_statement: true };
      transactions.push(t);
      return t;
   };
   for (let i = 0; i < MONTHS; i++) {
      const invoiceId = i + 1, date = monthStart(i + 1), newest = i === MONTHS - 1;
      const parent = { customer_invoice_id: invoiceId, parent_invoice_id: null, customer_id: CUSTOMER, billing_entity_id: ENTITY, invoice_number: `INV-${invoiceId}`,
         invoice_date: date, end_date: monthEnd(i), due_date: plusDays(date, 30), created_at: new Date(`${date}T09:00:00.000Z`), created_at_exact: `${date} 09:00:00`,
         beginning_balance: '0.00', total_charges: '3600.00', total_write_offs: '0.00', total_amount_due: '3600.00',
         remaining_balance_on_invoice: newest ? '1800.00' : '0.00', is_invoice_paid_in_full: !newest, sent_locked: true, notes: null, fully_paid_date: null };
      invoices.push(parent);
      statements.push({ customer_invoice_id: invoiceId, customer_id: CUSTOMER, entity_id: ENTITY, invoice_number: parent.invoice_number, invoice_date: date,
         end_date: parent.end_date, created_at_exact: parent.created_at_exact, beginning_balance: '0.00', total_charges: '3600.00', total_write_offs: '0.00',
         total_amount_due: '3600.00', notes: null, has_issue: false, is_replacement: false, frozen_lines_total: null, frozen_line_count: null, frozen_hours: null,
         frozen_credit_applied: null, folded_writeoffs: null, frozen_writeoff_total: null, frozen_job_writeoffs: null, after_activation: false, cutover_source: false,
         stamped_lines_total: '3600.00', stamped_line_count: '72', stamped_fractional_count: '0' });
      for (let k = 0; k < LINES_PER_MONTH; k++) {
         const t = work(plusDays(monthStart(i), k % 28), invoiceId, k % 10 !== 9);
         const wrongYear = (i * LINES_PER_MONTH + k) % 200 === 0;
         line(t, wrongYear ? { job_label: '2020 Individual return', notes: 'Prepared the 2019 return' } : {});
      }
      // Four (or, for the newest, two) payments; snapshot ids descend while creation time ascends.
      const count = newest ? 2 : 4, payDay = plusDays(date, 6);
      for (let k = 0; k < count; k++) {
         const id = snapshotId + (count - 1 - k), exact = `${payDay} 12:00:00.12345${k}`;
         const remaining = (3600 - 900 * (k + 1)).toFixed(2);
         invoices.push({ customer_invoice_id: id, parent_invoice_id: invoiceId, customer_id: CUSTOMER, billing_entity_id: ENTITY, invoice_number: parent.invoice_number,
            invoice_date: date, end_date: parent.end_date, due_date: parent.due_date, created_at: new Date(`${payDay}T12:00:00.123Z`), created_at_exact: exact,
            beginning_balance: '0.00', total_charges: '3600.00', total_write_offs: '0.00', total_amount_due: '3600.00', remaining_balance_on_invoice: remaining,
            is_invoice_paid_in_full: remaining === '0.00', sent_locked: false, notes: null, fully_paid_date: null });
         payments.push({ payment_id: paymentId++, customer_id: CUSTOMER, billing_entity_id: ENTITY, customer_invoice_id: id, payment_amount: '-900.00',
            payment_date: payDay, created_at: new Date(`${payDay}T12:00:00.123Z`), created_at_exact: exact, note: null, form_of_payment: 'Check', retainer_id: null });
      }
      snapshotId += 10;
   }
   for (let k = 0; k < UNBILLED; k++) {
      const t = work(plusDays('2026-01-02', k % 58), null, true);
      line(t, k < RULE_LINES ? { rule_reasons: ['Unlisted work'] } : {});
   }
   for (let k = 0; k < UNLINKED; k++) {
      const date = plusDays('2026-02-01', k % 20);
      payments.push({ payment_id: paymentId++, customer_id: CUSTOMER, billing_entity_id: ENTITY, customer_invoice_id: null, payment_amount: '-10.00',
         payment_date: date, created_at: new Date(`${date}T15:00:00.000Z`), created_at_exact: `${date} 15:00:00`, note: null, form_of_payment: 'Cash', retainer_id: null });
   }
   for (let k = 0; k < WRITEOFFS; k++) {
      const date = plusDays(monthStart(k), 10);
      writeoffs.push({ writeoff_id: k + 1, customer_id: CUSTOMER, billing_entity_id: ENTITY, customer_invoice_id: null, customer_job_id: JOB, writeoff_amount: '-5.00',
         writeoff_date: date, created_at: new Date(`${date}T10:00:00.000Z`), created_at_exact: `${date} 10:00:00`, writeoff_reason: 'Courtesy', note: null });
   }
   const customer = { customer_id: CUSTOMER, display_name: 'Synthetic Large Client', business_name: null };
   const entity = { billing_entity_id: ENTITY, name: 'Main' };
   const rows = { invoices, payments, writeoffs, transactions, retainers: [], retainerEvents: [], corrections: [] };
   const period = { billingDate: '2026-03-31', workThroughDate: '2026-03-31' };
   return { accountId: ACCOUNT, customer, entity, rows, lines, statements, period,
      explainInput: () => ({ includeLedger: false, customer, entity, rows, lines, statements, drafts: [], legacyGate: false, engine: null, ar: null,
         creditApplications: [], openFlags: [], period, requester: { accountId: ACCOUNT, userId: 3 } }) };
}

/**
 * Inputs for legacy-obligations.derive at scale: `parents` statements with four child snapshots each and one $20
 * payment per snapshot. Half the parents carry a brought-forward balance (their payments are not exact links).
 */
function legacyLedger({ parents = 2000 } = {}) {
   const invoices = [], payments = [];
   let paymentId = 1;
   for (let i = 0; i < parents; i++) {
      const id = i + 1, date = plusDays('2010-01-01', i * 2), exact = `${date} 09:00:00`;
      invoices.push({ customer_invoice_id: id, parent_invoice_id: null, invoice_number: `INV-${id}`, invoice_date: date, due_date: null,
         created_at_exact: exact, total_charges: '100.00', total_write_offs: '0.00', beginning_balance: i % 2 ? '50.00' : '0.00', remaining_balance_on_invoice: '20.00' });
      for (let k = 0; k < 4; k++) {
         const snapshot = 1000000 + i * 4 + k, at = `${plusDays(date, 1)} 12:00:00.00000${k}`;
         invoices.push({ customer_invoice_id: snapshot, parent_invoice_id: id, invoice_number: `INV-${id}`, invoice_date: date, due_date: null,
            created_at_exact: at, total_charges: '100.00', total_write_offs: '0.00', beginning_balance: '0.00', remaining_balance_on_invoice: String(80 - 20 * k) });
         payments.push({ payment_id: paymentId++, customer_invoice_id: snapshot, payment_amount: '-20.00', payment_date: plusDays(date, 1), created_at_exact: at });
      }
   }
   // Half of the gross charges are still open: the rest is reduced by exact links first, then oldest-first.
   return { invoices, payments, billedCents: parents * 100 * 100 / 2, asOf: '2026-12-01' };
}

module.exports = { build, legacyLedger, EXPECTED };
