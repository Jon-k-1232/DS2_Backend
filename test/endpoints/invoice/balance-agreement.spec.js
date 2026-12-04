'use strict';
// Create Invoice, Account Audit and AR must agree on a client's current balance.
// Unit tests for the Create Invoice side: the grid's client list and chain summary,
// the engine's outstanding filter, the invoice-detail scope, and the ledger fingerprint.
const knex = require('knex');
const scope = require('../../../src/endpoints/billingEntities/entity-context');
const invoiceService = require('../../../src/endpoints/invoice/invoice-service');
const customerService = require('../../../src/endpoints/customer/customer-service');
const { _invoiceEligibilityPerCustomer: eligibility, _currentChainsSummary: chains } = require('../../../src/endpoints/invoice/invoiceEligibility/invoiceEligibility');
const { groupAndTotalOutstandingInvoices } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/outstandingInvoicesCalculations');

const CID = 77;
const number = id => `INV-2026-${String(id).padStart(5, '0')}`;
const parent = (id, date, remaining, created, extra = {}) => ({ customer_invoice_id: id, parent_invoice_id: null, customer_id: CID,
   invoice_number: number(id), invoice_date: date, remaining_balance_on_invoice: remaining, created_at: created, ...extra });
const child = (id, parentId, date, remaining, created, extra = {}) => ({ ...parent(parentId, date, remaining, created), customer_invoice_id: id, parent_invoice_id: parentId, ...extra });

// Compile real readers with knex; the runner answers without a connection and records every query.
const compiled = answer => {
   const db = knex({ client: 'pg' }), queries = [];
   db.client.runner = builder => ({ run: async () => { const q = builder.toSQL(); queries.push(q); return answer(q); } });
   return { db, queries };
};

describe('Create Invoice grid lists inactive and address-less clients that carry a balance', () => {
   it('reads every client of the account with a LEFT JOIN on its active address', () => {
      const { sql, bindings } = customerService.getBillingCandidates(knex({ client: 'pg' }), 1).toSQL();
      expect(sql).to.include('left join "customer_information" on "customers"."customer_id" = "customer_information"."customer_id"')
         .and.include('"customer_information"."is_this_address_active" = ?')
         .and.not.include('is_customer_active');
      expect(bindings).to.deep.equal([true, 1, 1]);
      // A missing address must not null the client's own ids (pg keeps the last duplicate column).
      expect(sql).to.match(/"customer_information"\.\*, "customers"\."customer_id", "customers"\."account_id" from/);
   });

   it('lists them flagged and not selectable; an active client with an address stays selectable', () => {
      const clients = [
         { customer_id: 1, display_name: 'Gone', is_customer_active: false, customer_info_id: 11 },
         { customer_id: 2, display_name: 'Nowhere', is_customer_active: true, customer_info_id: null },
         { customer_id: 3, display_name: 'Normal', is_customer_active: true, customer_info_id: 13 }
      ];
      const invoices = Object.fromEntries(clients.map(c => [c.customer_id, [{ ...parent(c.customer_id, '2026-08-01', 120, '2026-08-01T20:00:00Z'), customer_id: c.customer_id }]]));
      const rows = eligibility(clients, invoices, {}, {}, {}, {}, '2026-09-22');
      expect(rows.map(r => [r.customer_id, r.outstanding_invoice_total, r.billing_blocked_reason, r.selectable_for_billing])).to.deep.equal([
         [1, 120, 'inactive', false],
         [2, 120, 'no billing address', false],
         [3, 120, null, true]
      ]);
   });

   it('still hides an inactive client with nothing owed or pending', () => {
      const gone = { customer_id: 1, is_customer_active: false, customer_info_id: null };
      expect(eligibility([gone], { 1: [{ ...parent(1, '2026-08-01', 0, '2026-08-01T20:00:00Z'), customer_id: 1 }] }, {}, {}, {}, {}, '2026-09-22')).to.have.lengthOf(0);
   });
});

describe('currentChainsSummary follows the engine', () => {
   it('does not count a chain absorbed by an existing statement, even with a stale balance', () => {
      const absorbed = parent(1, '2026-08-01', 300, '2026-08-01T09:00:00Z', { notes: `[absorbed_by:${number(2)}@2026-08-01]` });
      const absorber = parent(2, '2026-08-01', 500, '2026-08-01T10:00:00Z');
      const summary = chains([absorbed, absorber]);
      expect(summary.outstandingTotal).to.equal(500);
      expect(summary.outstandingRecords.map(r => r.customer_invoice_id)).to.deep.equal([2]);
   });

   it('applies the marker on the latest snapshot too', () => {
      const root = parent(1, '2026-08-01', 300, '2026-08-01T09:00:00Z');
      const stale = child(3, 1, '2026-08-01', 300, '2026-08-01T11:00:00Z', { notes: `[absorbed_by:${number(2)}@2026-08-01]` });
      expect(chains([root, stale, parent(2, '2026-08-01', 500, '2026-08-01T10:00:00Z')]).outstandingTotal).to.equal(500);
   });

   it('keeps the balance of a marked chain whose absorber does not exist', () => {
      const orphan = parent(1, '2026-08-01', 300, '2026-08-01T09:00:00Z', { notes: '[absorbed_by:INV-2099-00001@2026-08-01]' });
      expect(chains([orphan, parent(2, '2026-08-01', 500, '2026-08-01T10:00:00Z')]).outstandingTotal).to.equal(800);
   });

   it('picks the latest snapshot to the microsecond when two share a millisecond', () => {
      const root = parent(1, '2026-08-01', 500, '2026-08-01T09:00:00Z');
      const later = child(4, 1, '2026-08-01', 150, '2026-08-10T10:00:00.123Z', { created_at_exact: '2026-08-10 10:00:00.1239' });
      const earlier = child(5, 1, '2026-08-01', 200, '2026-08-10T10:00:00.123Z', { created_at_exact: '2026-08-10 10:00:00.1231' });
      expect(chains([root, earlier, later]).outstandingRecords[0].customer_invoice_id).to.equal(4);
   });
});

describe('Create Invoice pending gate compares at microsecond precision', () => {
   const customer = { customer_id: CID, display_name: 'Acme' };
   // Statement row at .123100; both entries share its JavaScript millisecond.
   const statement = parent(1, '2026-08-01', 0, '2026-08-01T20:00:00.123Z', { created_at_exact: '2026-08-01 20:00:00.1231' });
   const at = (exact, extra) => ({ customer_id: CID, created_at: '2026-08-01T20:00:00.123Z', created_at_exact: exact, ...extra });

   it('counts a write-off created microseconds after the statement, not one created just before it', () => {
      const after = at('2026-08-01 20:00:00.1239', { writeoff_amount: -50 });
      const before = at('2026-08-01 20:00:00.123', { writeoff_amount: -40 }); // .123000 < .123100
      const [row] = eligibility([customer], { [CID]: [statement] }, {}, {}, { [CID]: [after, before] }, {}, '2026-09-22');
      expect(row.write_off_count).to.equal(1);
      expect(eligibility([customer], { [CID]: [statement] }, {}, {}, { [CID]: [before] }, {}, '2026-09-22')).to.have.lengthOf(0);
   });

   it('lists a client whose only pending item is a payment in the statement millisecond, after it', () => {
      const payment = at('2026-08-01 20:00:00.123101', { payment_amount: -25, customer_invoice_id: null });
      expect(eligibility([customer], { [CID]: [statement] }, {}, {}, {}, { [CID]: [payment] }, '2026-09-22')).to.have.lengthOf(1);
      const billed = at('2026-08-01 20:00:00.1231', { payment_amount: -25, customer_invoice_id: null }); // same instant: billed
      expect(eligibility([customer], { [CID]: [statement] }, {}, {}, {}, { [CID]: [billed] }, '2026-09-22')).to.have.lengthOf(0);
   });
});

describe('outstanding calculator treats a legacy self-parent as the chain parent', () => {
   it('excludes a chain absorbed per its self-parent row, though the latest snapshot has no marker', () => {
      const legacy = parent(5, '2026-08-01', 200, '2026-08-01T09:00:00Z', { parent_invoice_id: 5, notes: `[absorbed_by:${number(6)}@2026-08-01]` });
      const snapshot = child(7, 5, '2026-08-01', 200, '2026-08-05T09:00:00Z'); // stale, carries no marker
      const absorber = parent(6, '2026-08-01', 50, '2026-08-01T10:00:00Z');
      const result = groupAndTotalOutstandingInvoices(CID, {
         customerOutstandingInvoices: { [CID]: [absorber, snapshot, legacy] },
         lastInvoiceDateByCustomerID: { [CID]: '2026-08-01' }
      });
      expect(result.outstandingInvoiceTotal).to.equal(50);
      expect(result.outstandingInvoiceRecords.map(r => r.customer_invoice_id)).to.deep.equal([6]);
   });
});

describe('invoice detail reads outstanding invoices in the invoice business', () => {
   const stubbed = async (fn) => {
      const original = { dates: invoiceService.getLastInvoiceDatesByCustomerID, outstanding: invoiceService.getOutstandingInvoices };
      const seen = [];
      invoiceService.getLastInvoiceDatesByCustomerID = async (db, a, ids) => { seen.push(['dates', scope.current(), ids]); return { [ids[0]]: '2026-08-01' }; };
      invoiceService.getOutstandingInvoices = async (db, a, ids, dates) => { seen.push(['outstanding', scope.current(), dates]); return { [ids[0]]: [] }; };
      try { return { result: await fn(), seen }; } finally {
         invoiceService.getLastInvoiceDatesByCustomerID = original.dates;
         invoiceService.getOutstandingInvoices = original.outstanding;
      }
   };

   it('uses the invoice row business', async () => {
      const db = { raw: async () => { throw new Error('the row already names its business'); } };
      const { result, seen } = await stubbed(() => invoiceService.getOutstandingInvoicesForInvoice(db, 1, { customer_invoice_id: 55, customer_id: CID, billing_entity_id: 3 }));
      expect(result).to.deep.equal({ [CID]: [] });
      expect(seen).to.deep.equal([['dates', 3, [CID]], ['outstanding', 3, { [CID]: '2026-08-01' }]]);
      expect(scope.current()).to.equal(null);
   });

   it('resolves a legacy row business with ds2_effective_entity', async () => {
      const calls = [];
      const db = { raw: async (sql, bindings) => { calls.push([sql, bindings]); return { rows: [{ billing_entity_id: 4 }] }; } };
      const { seen } = await stubbed(() => invoiceService.getOutstandingInvoicesForInvoice(db, 1, { customer_invoice_id: 55, customer_id: CID, billing_entity_id: null }));
      expect(calls[0][0]).to.include('ds2_effective_entity');
      expect(calls[0][1]).to.deep.equal([1, 55]);
      expect(seen.map(s => s[1])).to.deep.equal([4, 4]);
   });
});

describe('getOutstandingInvoices child snapshots', () => {
   it('reads children in the caller account only', async () => {
      const { db, queries } = compiled(({ sql }) => (sql.includes('"parent_invoice_id" in') ? [] : [parent(30, '2026-08-01', 40, '2026-08-01')]));
      await invoiceService.getOutstandingInvoices(db, 1, [CID], { [CID]: '2026-08-01' });
      const children = queries.find(q => q.sql.includes('"parent_invoice_id" in'));
      expect(children.sql).to.include('where "account_id" = ? and "parent_invoice_id" in (?)');
      expect(children.bindings).to.deep.equal([1, 30]);
   });
});

describe('getLedgerFingerprint', () => {
   const subledger = ['payment_receipts', 'ar_obligations', 'ar_applications', 'client_credit_lots', 'client_credit_events', 'receipt_events'];
   const scoped = ['customer_payments', 'customer_writeoffs', 'customer_invoices', 'customer_transactions', 'customer_retainers_and_prepayments', 'retainer_events'];
   const read = (queries, table) => queries.find(q => q.sql.includes(`from "${table}" as "ledger"`));
   const fingerprint = async entityId => {
      const run = compiled(() => [{ customer_id: 7, fp: '1:x' }]);
      const result = entityId === undefined
         ? await invoiceService.getLedgerFingerprint(run.db, 1, [7])
         : await scope.run(entityId, () => invoiceService.getLedgerFingerprint(run.db, 1, [7]));
      return { ...run, result };
   };

   it('filters the receipt and credit subledger to the selected business', async () => {
      const { queries, result } = await fingerprint(3);
      for (const table of subledger) {
         const q = read(queries, table);
         expect(q.sql, table).to.include('"ledger"."billing_entity_id" = ?');
         expect(q.bindings, table).to.deep.equal([1, 7, 3]);
      }
      // The entity views already scope these; no extra filter.
      for (const table of scoped) expect(read(queries, table).sql, table).to.not.include('"ledger"."billing_entity_id" = ?');
      expect(result[7].split('/')).to.have.lengthOf(12);
   });

   it('applies no business filter outside a business scope', async () => {
      const { queries } = await fingerprint(undefined);
      for (const table of subledger) expect(read(queries, table).sql, table).to.not.include('"ledger"."billing_entity_id" = ?');
   });

   it('hashes row versions instead of whole rows, except customer_invoices', async () => {
      const { queries } = await fingerprint(3);
      for (const table of ['customer_payments', 'customer_writeoffs', 'customer_transactions', 'customer_retainers_and_prepayments']) {
         const q = read(queries, table);
         expect(q.sql, table).to.include('from "audit_events"').and.include('max("event_id") as "last_event_id"')
            .and.include('ev.last_event_id').and.not.include('to_jsonb(ledger)');
         expect(q.bindings.slice(0, 3), table).to.deep.equal([1, table, 7]);
      }
      for (const table of ['retainer_events', ...subledger]) {
         const q = read(queries, table);
         expect(q.sql, table).to.not.include('to_jsonb(ledger)').and.not.include('audit_events').and.include('ledger.billing_entity_id::text');
      }
      // Its entity view substitutes cutover opening slices without writing the row.
      expect(read(queries, 'customer_invoices').sql).to.include('to_jsonb(ledger)::text').and.not.include('audit_events');
   });
});
