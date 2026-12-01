/**
 * a2b-D2: a client whose newest chain is marked `[absorbed_by:…]` naming a statement that
 * does not exist (an orphan marker). One rule in every view (Engine, Account Audit, AR): a
 * marked chain counts only when its absorber is missing; then it keeps its balance and the
 * client is flagged. A chain whose absorber exists is carried there, even with a stale balance.
 * Account-wide reads never fail; reconstruction (ensure) works; posting new money still refuses.
 *
 * No database: the shared in-memory knex stand-in and the pure engine calculator.
 */
const { expect } = require('chai');
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const { groupAndTotalOutstandingInvoices } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/outstandingInvoicesCalculations');
const { getCurrentChainTargets } = require('../../../src/endpoints/payments/payment-logic');
const legacy = require('../../../src/endpoints/payments/legacy-obligations');
const { readMany } = require('../../../src/endpoints/payments/receipt-balances');
const receivablesReport = require('../../../src/endpoints/payments/receivables-report');
const { auditCustomerLedger } = require('../../../src/endpoints/accountAudit/account-audit-logic');
const { today } = require('../../../src/endpoints/payments/receipt-values');

const MARKER = '[absorbed_by:INV-2099-00001@2099-01-01]';
const statement = (customerId, id, remaining, notes = null, extra = {}) => ({
   account_id: 1, customer_id: customerId, customer_invoice_id: id, parent_invoice_id: null, invoice_number: `A2-${id}`,
   invoice_date: '2026-01-15', due_date: '2026-01-15', beginning_balance: '0.00', total_charges: remaining, total_write_offs: '0.00',
   remaining_balance_on_invoice: remaining, notes, created_at: '2026-01-15T17:00:00.000Z', created_at_exact: `2026-01-15 17:00:0${id % 10}`, ...extra
});
const broken = statement(2, 10, '200.00', MARKER);
const healthy = statement(3, 20, '100.00');
// databaseCutoffs reads clock_timestamp() when no recordedThrough is given (ensure).
const clock = sql => (/clock_timestamp\(\) AT TIME ZONE/.test(sql) ? Promise.resolve({ rows: [{ cutoff: new Date().toISOString() }] }) : undefined);
const db = (invoices = [broken, healthy]) => buildStubDb({ customer_invoices: invoices, customer_payments: [], customer_retainers_and_prepayments: [] }, clock);
const live = () => ({ asOf: today(), recordedThrough: new Date(Date.now() + 60000).toISOString() });
const preloaded = (...rows) => ({ invoices: rows, paymentSources: [], retainerSources: [] });
const scope = customerId => ({ accountId: 1, customerId, entityId: 5 });

// Runs fn with the wall clock (Date and dayjs) moved forward, then restores it.
const withClockAdvanced = async (ms, fn) => {
   const RealDate = Date;
   class Shifted extends RealDate {
      constructor(...args) { super(...(args.length ? args : [RealDate.now() + ms])); }
      static now() { return RealDate.now() + ms; }
   }
   global.Date = Shifted;
   try { return await fn(); } finally { global.Date = RealDate; }
};

describe('a2b-D2 Engine: a marked chain that still carries a balance is billed debt', () => {
   const engine = rows => groupAndTotalOutstandingInvoices(7, {
      customerOutstandingInvoices: { 7: rows }, lastInvoiceDateByCustomerID: { 7: '2026-01-15' }, customerPayments: {}, customerWriteOffs: {}
   });

   it('counts a marked newest chain with no absorber at its remaining, as Account Audit does', () => {
      const result = engine([{ ...broken }]);
      expect(result.outstandingInvoiceTotal).to.equal(200);
      expect(result.outstandingInvoiceRecords.map(r => r.customer_invoice_id)).to.deep.equal([10]);
   });

   it('still excludes a really absorbed chain: its marked latest snapshot is zero', () => {
      const zeroChild = { ...broken, customer_invoice_id: 11, parent_invoice_id: 10, remaining_balance_on_invoice: '0.00' };
      const original = { ...broken, notes: null, remaining_balance_on_invoice: '300.00' };
      expect(engine([zeroChild, original]).outstandingInvoiceTotal).to.equal(0);
      const sameDayLive = { ...healthy, invoice_number: 'A2-LIVE' };
      expect(engine([{ ...broken, remaining_balance_on_invoice: '0.00' }, sameDayLive]).outstandingInvoiceTotal).to.equal(100);
   });

   it('sums an orphan beside an independent same-date chain ($300), like the AR read below', () => {
      expect(engine([{ ...broken }, { ...healthy, customer_id: 2, invoice_number: 'A2-21' }]).outstandingInvoiceTotal).to.equal(300);
   });
});

describe('a2b-D2 one rule in Engine, Audit and AR: a marked chain counts only when its absorber is missing', () => {
   // A same-day carrier A2-71 exists; the source A2-70 is marked absorbed by it but its
   // snapshot still (stale) shows $200. The client owes $200, not $400.
   const stale = statement(2, 70, '200.00', '[absorbed_by:A2-71@2026-01-15]');
   const carrier = statement(2, 71, '200.00');
   const engine = (rows, marker) => groupAndTotalOutstandingInvoices(2, {
      customerOutstandingInvoices: { 2: rows }, lastInvoiceDateByCustomerID: { 2: '2026-01-15' }, customerPayments: {}, customerWriteOffs: {},
      lastInvoiceMarkerByCustomerID: marker ? { 2: { invoice_number: marker } } : {}
   }).outstandingInvoiceTotal;
   const audit = invoices => auditCustomerLedger({ customer: { customer_id: 2, display_name: 'D2', is_customer_active: true }, invoices,
      payments: [], writeoffs: [], transactions: [] }).totals.outstanding_invoices;

   it('Engine: $200 for a real same-day carrier with a stale nonzero source, and for a missing absorber', () => {
      expect(engine([{ ...stale }, { ...carrier }], 'A2-71')).to.equal(200);
      // The paid carrier is not in the engine's rows; it is still the newest statement.
      expect(engine([{ ...stale }], 'A2-71')).to.equal(0);
      expect(engine([{ ...broken }], 'A2-10')).to.equal(200);
   });

   it('Account Audit: the same two answers', () => {
      expect(audit([{ ...stale }, { ...carrier }])).to.equal(200);
      expect(audit([{ ...broken }])).to.equal(200);
   });

   it('AR (live and historical): the same two answers, and only the missing absorber is flagged', async () => {
      for (const options of [{}, live(), { ...live(), asOf: '2026-06-30' }]) {
         const real = await legacy.plan(db([stale, carrier]), scope(2), options, preloaded(stale, carrier));
         expect(real.billedCents).to.equal(20000);
         expect(real).to.not.have.property('ledgerInconsistent');
         const orphan = await legacy.plan(db([broken]), scope(2), options, preloaded(broken));
         expect(orphan.billedCents).to.equal(20000);
         expect(orphan.ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-10']);
      }
   });

   it('AR replay: an absorber recorded after the cutoff does not change the earlier balance or flag', async () => {
      const cutoff = { asOf: '2026-06-30', recordedThrough: '2026-06-30T00:00:00Z' };
      const named = statement(2, 61, '200.00', null, { invoice_number: 'INV-2099-00001', invoice_date: '2026-07-15', due_date: '2026-07-15',
         created_at: '2026-07-15T17:00:00.000Z', created_at_exact: '2026-07-15 17:00:01' });
      const before = await legacy.plan(db([broken]), scope(2), { ...cutoff }, preloaded(broken));
      const after = await legacy.plan(db([broken, named]), scope(2), { ...cutoff }, preloaded(broken, named));
      for (const report of [before, after]) {
         expect(report.billedCents).to.equal(20000);
         expect(report.ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-10']);
      }
      const flags = await legacy.subledgerInconsistencies(db([broken, named]), 1, [2], cutoff);
      expect(flags[2].invoiceNumbers).to.deep.equal(['A2-10']);
   });
});

describe('a2b-D2 Engine resolves an absorber that is fully paid and pruned from its rows', () => {
   // A2-70 still shows a stale $200 carried by A2-71; A2-71 is fully paid (its latest child is
   // zero and paid), and A2-73 is a later same-day statement for new work. The client owes $50.
   const source = statement(2, 70, '200.00', '[absorbed_by:A2-71@2026-01-15]');
   const carrier = statement(2, 71, '200.00', null, { beginning_balance: '200.00', total_charges: '0.00', created_at: '2026-01-15T17:30:00.000Z' });
   const carrierPaid = { ...carrier, customer_invoice_id: 72, parent_invoice_id: 71, remaining_balance_on_invoice: '0.00',
      is_invoice_paid_in_full: true, created_at: '2026-01-15T17:45:00.000Z' };
   const later = statement(2, 73, '50.00', null, { created_at: '2026-01-15T18:00:00.000Z' });
   // The real reader, compiled with knex; rows come back in its ORDER BY created_at DESC.
   const invoiceDb = () => {
      const pg = require('knex')({ client: 'pg' });
      pg.client.runner = builder => ({ run: async () => {
         const { sql, bindings } = builder.toSQL();
         if (sql.includes('"parent_invoice_id" in')) return [carrierPaid].filter(c => bindings.includes(c.parent_invoice_id));
         return [later, carrier, source];
      } });
      return pg;
   };
   const serviceInputs = async () => {
      const statementNumbersByCustomerID = {};
      const lastInvoiceDateByCustomerID = { 2: '2026-01-15' };
      const customerOutstandingInvoices = await require('../../../src/endpoints/invoice/invoice-service')
         .getOutstandingInvoices(invoiceDb(), 1, [2], lastInvoiceDateByCustomerID, { statementNumbersByCustomerID });
      return { customerOutstandingInvoices, lastInvoiceDateByCustomerID, statementNumbersByCustomerID,
         lastInvoiceMarkerByCustomerID: { 2: { invoice_number: 'A2-73' } }, customerPayments: {}, customerWriteOffs: {} };
   };

   it('Create Invoice counts $50: the service prunes the paid carrier but hands the calculator every statement number', async () => {
      const inputs = await serviceInputs();
      expect(inputs.customerOutstandingInvoices[2].map(r => r.customer_invoice_id)).to.deep.equal([73, 70]);
      expect(inputs.statementNumbersByCustomerID).to.deep.equal({ 2: ['A2-73', 'A2-71', 'A2-70'] });
      const result = groupAndTotalOutstandingInvoices(2, inputs);
      expect(result.outstandingInvoiceTotal).to.equal(50);
      expect(result.outstandingInvoiceRecords.map(r => r.customer_invoice_id)).to.deep.equal([73]);
      // Resolved only from the pruned rows and the newest statement, A2-70's $200 was counted again.
      const { statementNumbersByCustomerID, ...pruned } = inputs;
      expect(groupAndTotalOutstandingInvoices(2, pruned).outstandingInvoiceTotal).to.equal(250);
   });

   it('Account Audit agrees: $50 and no same-day duplicate warning', () => {
      const report = auditCustomerLedger({ customer: { customer_id: 2, display_name: 'D2', is_customer_active: true },
         invoices: [source, carrier, carrierPaid, later], payments: [], writeoffs: [], transactions: [] });
      expect(report.totals.outstanding_invoices).to.equal(50);
      expect(report.discrepancies.map(d => d.kind)).to.not.include('duplicate_same_day_parent_invoices');
   });
});

describe('a2b-D2 Account Audit same-day warning uses the same uncarried group as the total', () => {
   const stale = statement(2, 70, '200.00', '[absorbed_by:A2-71@2026-01-15]');
   const carrier = statement(2, 71, '200.00');
   const audit = invoices => auditCustomerLedger({ customer: { customer_id: 2, display_name: 'D2', is_customer_active: true }, invoices,
      payments: [], writeoffs: [], transactions: [] });
   const duplicates = report => report.discrepancies.filter(d => d.kind === 'duplicate_same_day_parent_invoices');

   it('a $200 source with its $200 carrier: total $200 and no warning to delete statements', () => {
      const report = audit([{ ...stale }, { ...carrier }]);
      expect(report.totals.outstanding_invoices).to.equal(200);
      expect(duplicates(report)).to.deep.equal([]);
   });

   it('a real same-day duplicate beside a carried source: the warning lists and sums only the counted chains', () => {
      const report = audit([{ ...stale }, { ...carrier }, statement(2, 74, '50.00')]);
      expect(report.totals.outstanding_invoices).to.equal(250);
      const [warning, ...more] = duplicates(report);
      expect(more).to.deep.equal([]);
      expect(warning.invoice_numbers).to.have.members(['A2-71', 'A2-74']);
      expect(warning.diff_amount).to.equal(250);
      expect(warning.detail).to.include('Combined remaining $250.00');
      expect(warning.detail).to.not.include('A2-70');
   });
});

describe('a2b-D2 ledgerInconsistency resolves each marker inside the client and business', () => {
   it('flags an orphan with its balance', () => {
      expect(legacy.ledgerInconsistency([broken])).to.include({ code: 'ABSORBED_WITHOUT_ABSORBER', openCents: 20000 });
      expect(legacy.ledgerInconsistency([broken]).invoiceNumbers).to.deep.equal(['A2-10']);
   });

   it('flags a zero-balance orphan too', () => {
      const found = legacy.ledgerInconsistency([{ ...broken, remaining_balance_on_invoice: '0.00' }]);
      expect(found.invoiceNumbers).to.deep.equal(['A2-10']);
      expect(found.openCents).to.equal(0);
   });

   it('flags only the orphan when an independent unmarked chain shares the newest date', () => {
      const other = statement(2, 21, '100.00');
      expect(legacy.ledgerInconsistency([broken, other]).invoiceNumbers).to.deep.equal(['A2-10']);
   });

   it('finds a marker on the latest child snapshot as well as on the parent', () => {
      const parent = statement(2, 30, '200.00');
      const child = { ...parent, customer_invoice_id: 31, parent_invoice_id: 30, notes: MARKER, created_at_exact: '2026-01-16 09:00:00' };
      expect(legacy.ledgerInconsistency([parent, child]).invoiceNumbers).to.deep.equal(['A2-30']);
   });

   it('does not flag a real absorption: same-day re-bill or carry-forward with its absorber present', () => {
      const absorbed = statement(2, 40, '0.00', '[absorbed_by:A2-41@2026-01-15]');
      const absorber = statement(2, 41, '250.00');
      expect(legacy.ledgerInconsistency([absorbed, absorber])).to.equal(null);
      const older = statement(2, 42, '0.00', '[absorbed_by:A2-43@2026-02-15]', { invoice_date: '2025-12-15' });
      const newer = statement(2, 43, '250.00', null, { invoice_date: '2026-02-15' });
      expect(legacy.ledgerInconsistency([older, newer])).to.equal(null);
   });

   it('resolves an absorber only within the rows of this client and business', () => {
      // The absorber number exists, but only in another business (not in these rows).
      const marked = statement(2, 50, '200.00', '[absorbed_by:B-1@2026-02-01]');
      expect(legacy.ledgerInconsistency([marked]).invoiceNumbers).to.deep.equal(['A2-50']);
   });
});

describe('a2b-D2 account-wide reads isolate the client; reconstruction and posting are separate', () => {
   it('getCurrentChainTargets (the posting guard) still refuses new money for the inconsistent client', async () => {
      const error = await caught(getCurrentChainTargets(db(), 1, 2));
      expect(error && error.statusCode).to.equal(422);
      expect(error.message).to.match(/A2-10/);
   });

   it('the account-wide read plans the client at its standing $200 and flags it', async () => {
      const report = await legacy.plan(db(), scope(2), live(), preloaded(broken));
      expect(report.billedCents).to.equal(20000);
      expect(report.obligations.map(o => o.openCents)).to.deep.equal([20000]);
      expect(report.ledgerInconsistent.code).to.equal('ABSORBED_WITHOUT_ABSORBER');
      expect(report.ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-10']);
   });

   it('counts the orphan beside an independent same-date chain ($300) and flags only the orphan', async () => {
      const other = statement(2, 21, '100.00');
      const report = await legacy.plan(db([broken, other]), scope(2), live(), preloaded(broken, other));
      expect(report.billedCents).to.equal(30000);
      expect(report.ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-10']);
   });

   it('a past as-of replays the orphan at $200 with the flag', async () => {
      const report = await legacy.plan(db(), scope(2), { ...live(), asOf: '2026-06-30' }, preloaded(broken));
      expect(report.billedCents).to.equal(20000);
      expect(report.ledgerInconsistent.code).to.equal('ABSORBED_WITHOUT_ABSORBER');
   });

   it('replays the same cutoffs to the same balance after the clock advances', async () => {
      const cutoff = live();
      const now = await legacy.plan(db(), scope(2), { ...cutoff }, preloaded(broken));
      const tomorrow = await withClockAdvanced(86400000, () => legacy.plan(db(), scope(2), { ...cutoff }, preloaded(broken)));
      const nextYear = await withClockAdvanced(400 * 86400000, () => legacy.plan(db(), scope(2), { ...cutoff }, preloaded(broken)));
      for (const report of [now, tomorrow, nextYear]) {
         expect(report.billedCents).to.equal(20000);
         expect(report.obligations.map(o => o.openCents)).to.deep.equal([20000]);
         expect(report.ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-10']);
      }
   });

   it('a healthy client is planned exactly as before, with no flag', async () => {
      const report = await legacy.plan(db(), scope(3), live(), preloaded(healthy));
      expect(report.billedCents).to.equal(10000);
      expect(report).to.not.have.property('ledgerInconsistent');
   });

   it('normal derivation (ensure) reconstructs the marked client\'s $200 opening instead of refusing', async () => {
      const stub = db();
      await legacy.ensure(stub, scope(2));
      expect(stub._store.ar_derivations).to.have.lengthOf(1);
      expect(stub._store.ar_obligations.map(o => [o.customer_id, o.amount, o.source_kind])).to.deep.equal([[2, '200.00', 'legacy_reconstructed']]);
      // Authorization to accept new money is separate and still refuses.
      const error = await caught(getCurrentChainTargets(stub, 1, 2));
      expect(error && error.statusCode).to.equal(422);
   });

   it('subledgerInconsistencies flags a derived client from its statement chains, and only that client', async () => {
      const flags = await legacy.subledgerInconsistencies(db(), 1, [2, 3], live());
      expect(Object.keys(flags)).to.deep.equal(['2']);
      expect(flags[2]).to.include({ code: 'ABSORBED_WITHOUT_ABSORBER', openCents: 20000 });
   });

   it('subledgerInconsistencies ignores statements recorded after the cutoff', async () => {
      const flags = await legacy.subledgerInconsistencies(db(), 1, [2], { asOf: '2026-01-14', recordedThrough: '2026-01-14T00:00:00Z' });
      expect(flags).to.deep.equal({});
   });

   it('includes a self-parent at the exact microsecond it was recorded', async () => {
      const earlier = statement(2, 80, '300.00');
      const self = statement(2, 81, '500.00', MARKER, { parent_invoice_id: 81, invoice_date: '2026-01-16',
         beginning_balance: '300.00', total_charges: '200.00', created_at_exact: '2026-01-16 09:00:00.000002' });
      for (const [suffix, cents] of [['000001', 30000], ['000002', 50000]]) {
         const cutoff = { asOf: '2026-01-16', recordedThrough: `2026-01-16T09:00:00.${suffix}Z` };
         const stub = db([earlier, self]);
         const report = await legacy.plan(stub, scope(2), cutoff, preloaded(earlier, self));
         expect(report.billedCents).to.equal(cents);
         const flags = await legacy.subledgerInconsistencies(stub, 1, [2], cutoff);
         expect(flags[2]?.invoiceNumbers).to.deep.equal(cents === 50000 ? ['A2-81'] : undefined);
      }
   });

   it('the AR reporting read returns the healthy client, the $200 orphan and a $0 orphan together, flags on the orphans only', async () => {
      const zero = statement(4, 30, '0.00', MARKER);
      const out = await readMany(db([broken, healthy, zero]), { accountId: 1, entityId: 5, customerIds: [2, 3, 4] }, live());
      expect(out[3].billedCents).to.equal(10000);
      expect(out[3]).to.not.have.property('ledgerInconsistent');
      expect(out[2].billedCents).to.equal(20000);
      expect(out[2].ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-10']);
      expect(out[4].billedCents).to.equal(0);
      expect(out[4].ledgerInconsistent.invoiceNumbers).to.deep.equal(['A2-30']);
   });

   it('the Account Audit receivables report (before derivation) returns the orphan\'s $200 with the flag instead of refusing', async () => {
      const stub = buildStubDb({ 'public.billing_entities': [{ account_id: 1, billing_entity_id: 5, name: 'Main', is_default: true }],
         customer_invoices: [broken], customer_payments: [], customer_retainers_and_prepayments: [] }, sql =>
         sql.includes('SELECT r.* FROM payment_receipts') ? { rows: [] } : clock(sql));
      const report = await receivablesReport.read(stub, 1, 2);
      expect(report.billed_balance).to.equal(200);
      expect(report.sections.map(s => s.billing_entity_id)).to.deep.equal([5]);
      expect(report.sections[0].obligations.map(o => o.openCents)).to.deep.equal([20000]);
      expect(report.sections[0].ledger_inconsistent.code).to.equal('ABSORBED_WITHOUT_ABSORBER');
   });
});
