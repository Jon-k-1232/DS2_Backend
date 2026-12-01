/**
 * Audit2 (a2a) reproductions that need no database: pure engine calculations. Each `it` asserts the CORRECT behaviour
 * and is titled with its finding id, so it fails while the defect exists. Run:
 *   DS2_ENV_FILE=.env.local node node_modules/mocha/bin/mocha --require test/setup.js test/endpoints/invoice/audit2-engine-repro.spec.js --exit --timeout 180000
 */
const { calculateInvoices } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');
const { groupAndTotalOutstandingInvoices } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/outstandingInvoicesCalculations');
const { createCsvData } = require('../../../src/endpoints/invoice/createInvoiceCsv/createInvoiceCsv');

const CID = 7;
const emptyData = (extra = {}) => ({
   lastInvoiceDateByCustomerID: {},
   customerOutstandingInvoices: { [CID]: [] },
   customerPayments: { [CID]: [] },
   customerRetainers: { [CID]: [] },
   customerTransactions: { [CID]: [] },
   customerWriteOffs: { [CID]: [] },
   ...extra
});
// Rows as node-postgres returns them: NUMERIC columns arrive as strings.
const charge = (id, amount) => ({ transaction_id: id, customer_id: CID, customer_job_id: 5, job_description: 'Fixture work', is_transaction_billable: true, total_transaction: amount });
const receipt = (id, amount) => ({ payment_id: id, customer_id: CID, customer_invoice_id: null, payment_amount: amount, form_of_payment: 'Check', note: null });

describe('a2a-DEF-01 component totals are exact cents', () => {
   it('a2a-DEF-01 $0.10 + $0.20 of billable lines is stored, printed and exported as thirty cents, not 0.30000000000000004', () => {
      const control = calculateInvoices([{ customer_id: CID }], emptyData({ customerTransactions: { [CID]: [charge(1, '0.10'), charge(2, '0.20')] } }))[0];
      expect(control.invoiceTotal, 'control: the statement total is already rounded once').to.equal(0.3);

      expect(control.transactions.transactionsTotal, 'transactionsTotal (stored in invoice_issues.payload)').to.equal(0.3);

      const payments = calculateInvoices([{ customer_id: CID }], emptyData({ customerPayments: { [CID]: [receipt(1, '-0.10'), receipt(2, '-0.20')] } }))[0];
      expect(payments.payments.paymentTotal, 'paymentTotal (stored in invoice_issues.payload)').to.equal(-0.3);

      const { buffer } = createCsvData([{ ...control, customerContactInformation: { display_name: 'Rounding Fixture' } }]);
      const cells = buffer.toString('utf8').split('\n')[1].split(',');
      // Thirty cents may be exported as '0.3' or as the currency form '0.30'; only the float residue '0.30000000000000004' is the defect.
      expect(cells[4], 'CSV "Transactions Total" cell').to.be.oneOf(['0.3', '0.30']);
   });
});

describe('a2a-DEF-03 same-day chains are not merged by invoice number', () => {
   const row = (id, number, remaining) => ({ customer_invoice_id: id, parent_invoice_id: null, customer_id: CID, invoice_number: number, invoice_date: '2026-08-01', remaining_balance_on_invoice: remaining, notes: null });
   const data = rows => emptyData({ lastInvoiceDateByCustomerID: { [CID]: '2026-08-01' }, customerOutstandingInvoices: { [CID]: rows } });

   it('a2a-DEF-03 two live same-day parents ($200 and $300) total $500 when their invoice numbers are null or equal', () => {
      const control = groupAndTotalOutstandingInvoices(CID, data([row(11, 'INV-B', '300.00'), row(10, 'INV-A', '200.00')]));
      expect(control.outstandingInvoiceTotal, 'control: distinct numbers').to.equal(500);

      // Same order the service uses: created_at DESC, so the newer chain arrives first.
      const nullNumbers = groupAndTotalOutstandingInvoices(CID, data([row(11, null, '300.00'), row(10, null, '200.00')]));
      expect(nullNumbers.outstandingInvoiceTotal, 'null invoice numbers').to.equal(500);

      const equalNumbers = groupAndTotalOutstandingInvoices(CID, data([row(11, 'DUP-1', '300.00'), row(10, 'DUP-1', '200.00')]));
      expect(equalNumbers.outstandingInvoiceTotal, 'equal invoice numbers').to.equal(500);
      expect(equalNumbers.outstandingInvoiceRecords, 'both chains are carried (and later absorbed)').to.have.lengthOf(2);
   });
});

// a2a-DEF-05 - verdict DESIGN / latent, no test (a direct round2(-1.005) assertion is not a billing requirement).
// ledger-helpers.js:11 is the documented formula, Math.round((n + EPSILON) * 100) / 100, which rounds a negative exact
// half-cent toward +infinity (round2(-1.005) is -1, round2(1.005) is 1.01); docs/ledger/ledger-conventions.md:99-100
// specify that formula and that a payment or write-off stores -round2(abs(input)), so sign symmetry is produced by the
// callers (payment-logic.js:418, :907, :1059; writeOffs-logic.js:80, :160; ledgerInput.js:48), which round the
// absolute amount before the sign is applied. No supported input reaches round2 with a negative half-cent:
//  - every ledger amount column is numeric(_,2) (migrations/schema-snapshot-2026-09-22.sql:589 payment_amount, :772
//    total_transaction, :806 writeoff_amount, :729-730 retainer amounts, :456 remaining_balance_on_invoice), so stored
//    values are exact cents;
//  - the engine calls (totalInvoice.js:14, :20; dataInsertionOrchestrator.js:288-300) round sums of those cent values,
//    which are never a half-cent (float residue like -0.30000000000000004 is far from one);
//  - the deltas (payment-logic.js:909, :962; writeOffs-logic.js:162, :171) subtract an already-rounded amount from a
//    stored cent value;
//  - the one remaining caller, ledger-helpers.js:210, parses a positive dollar figure from a system-written note.
// calculateInvoices.js:41 is likewise applied to a rounded total minus a cent-valued credit. So the claimed asymmetry
// cannot change a posted cent today. The float-sum residue that CAN reach a stored value is a2a-DEF-01 (above).

// a2b-D5 - three separate verdicts. The numbering year and the Phoenix-evening aging claim have no test (the previous
// helper-only assertion was removed: it failed on a documented fallback that no supported path reaches). The separate
// positive-offset aging failure is tested in test/integration/scenario-A2-a2b-D5.integration.spec.js.
//  - Numbering year: DESIGN. fetchInitialQueryItems (createInvoiceQueries.js:12) derives billingYear from billingDate and
//    "otherwise server year" - documented in docs/invoicing/create-invoice-engine.md:94. Every path that can issue or
//    preview a numbered statement supplies a billing date: statementDrafts/service.js:75 (billingDate) and :132 (the
//    workPeriod object, workPeriod.js:5-12, always carries billingDate), billingSnapshot.js:49, invoice-router.js:222,
//    explain-service.js:33, and void-and-rebill derives its year from the posted date (void-rebill.js:144). The only two
//    no-date callers (account-audit-router.js:29, scripts/drift-check.js:25) read balances and discard billingYear and
//    lastInvoiceNumber. No supported path returns a wrong-year invoice number.
//  - Aging bucket, legacy SQL / Phoenix evening: NOT-A-DEFECT on the public result. The legacy SQL buckets use NOW() (accounts-receivable-service.js:113,
//    :122-125), but getAging is replaced by the obligation-aging wrapper (accounts-receivable-service.js:331-332), which
//    spreads the legacy row first and then overwrites bucket_0_30 / bucket_31_60 / bucket_61_90 / bucket_over_90 /
//    oldest_days with buckets(state.obligations, cutoff.asOf) (obligation-aging.js:23-24 calls the legacy query, :33-37
//    build the row). cutoff.asOf is the request's
//    asOf or today() = billingDateToday(), the firm's America/Phoenix calendar day (receipt-values.js:3, :23-26;
//    billingDate.js:17-24), and age() compares two UTC-midnight day strings (obligation-aging.js:6). The AR route
//    (accounts-receivable-router.js:92-98), its CSV export (:138-145) and the analytics caller (analytics-router.js:346)
//    all go through that wrapper, so an evening run cannot move a 30-day statement into the 31-60 bucket.
//  - Aging bucket, runtime east of UTC: PLAUSIBLE (tested). The wrapper's own age calculation reads ar_obligations.obligation_date
//    as a node-postgres local-midnight Date (receipt-balances.js:14-17) and converts it with toISOString (receipt-values.js:16,
//    used at obligation-aging.js:6 and :9). With TZ=Pacific/Auckland a July 1 obligation becomes 2026-06-30, so on July 31 it
//    is 31 days old instead of 30 and lands in 31-60. Zones at or west of UTC, including America/Phoenix, are unaffected.
