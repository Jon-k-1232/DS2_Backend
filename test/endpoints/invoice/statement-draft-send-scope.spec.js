'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../billingReview/_stubDb');
const scope = require('../../../src/endpoints/billingEntities/entity-context');
const frozen = require('../../../src/endpoints/invoice/statementDrafts/frozen');

// The UI posts send with no business selection, so the request scope is empty and every draft
// must supply its own business. A selected business must still match every draft (404).
// The real send state machine and frozen helpers run; only external I/O is replaced.
describe('statement draft send business scope', () => {
   const root = '../../../src/endpoints/invoice/';
   const today = '2026-12-04';
   const key = '10000000-0000-4000-8000-000000000011';
   const fingerprint = Array.from({ length: 12 }, (_, i) => `fp${i}`).join('/');
   const lineHash = 'hash-of-transaction-1';
   const detail = {
      customer_id: 5, billingDate: today, workThroughDate: '2026-11-30', dueDate: '2026-12-19', invoiceNumber: 'INV-2026-00001', invoiceTotal: 120,
      accountBillingInformation: { account_name: 'Acme Billing' }, customerContactInformation: { display_name: 'Client Co' },
      transactions: { transactionsTotal: 120, transactionRecords: [{ jobID: 1, jobDescription: 'Consulting', jobTotal: 120 }],
         allTransactionRecords: [{ transaction_id: 1, is_transaction_billable: true }] },
      payments: { paymentTotal: 0, paymentsReceivedTotal: 0, paymentRecords: [] },
      writeOffs: { writeOffTotal: 0, writeOffsListedTotal: 0, writeOffRecords: [] },
      outstandingInvoices: { outstandingInvoiceTotal: 0, outstandingInvoiceRecords: [] },
      retainers: { retainerTotal: 0, retainerRecords: [], events: [] },
      receiptSummary: []
   };

   function isolated(entry, substitutes) {
      const pathname = require.resolve(entry), original = require.cache[pathname], restore = [];
      try {
         for (const [name, replacement] of Object.entries(substitutes)) {
            const p = require.resolve(name);
            restore.push([p, require.cache[p]]);
            require.cache[p] = { id: p, filename: p, loaded: true, exports: replacement };
         }
         delete require.cache[pathname];
         return require(pathname);
      } finally {
         restore.push([pathname, original]);
         for (const [p, row] of restore) { if (row) require.cache[p] = row; else delete require.cache[p]; }
      }
   }

   // `seen` records the request scope each issuance step ran under.
   const load = seen => isolated(root + 'statementDrafts/service', {
      [root + 'billingDate']: { billingDateToday: () => today },
      [root + '../billingEntities/entities-service']: { lockAccount: async () => {} },
      [root + '../billingEntities/invoice-entity']: { letterhead: async () => ({ account_id: 1, account_company_logo: null, entity_letterhead: { is_default: true } }) },
      [root + '../account/account-service']: { getAccount: async () => [{}] },
      [root + '../timesheets/internal-customers']: { loadInternalCustomerIds: async () => new Set() },
      [root + '../recurringCustomer/recurring-billing']: { assertReady: async () => {} },
      [root + 'invoice-service']: { getParentsOnDate: async () => [], getLedgerFingerprint: async () => { seen.fingerprint.push(scope.current()); return { 5: fingerprint }; } },
      [root + 'createInvoice/createInvoiceQueries']: { fetchStatementInputs: async () => ({
         invoiceQueryData: { customerTransactions: { 5: [{ transaction_id: 1, work_hash: lineHash, recurring_occurrence_id: null, occurrence_hash: null }] } },
         lastWorkThrough: null }) },
      [root + 'createInvoice/invoiceCalculations/calculateInvoices']: { calculateInvoices: () => [{ ...detail }] },
      [root + 'createInvoice/addDetailToInvoice/addInvoiceDetail']: { addInvoiceDetails: async () => [structuredClone(detail)], loadCompanyLogo: async () => Buffer.alloc(0) },
      [root + '../../utils/createAndSavePDFs']: { createPDFInvoices: async () => [{ buffer: Buffer.from('%PDF') }] },
      [root + 'invoiceDataInsertions/dataInsertionOrchestrator']: { prepareInsertion: async () => async () => {
         seen.commit.push(scope.current());
         return [{ customer_invoice_id: 500 + seen.commit.length }];
      } }
   });

   const draft = (draftId, status, entity = 3) => ({ account_id: 1, draft_id: draftId, customer_id: 5, billing_entity_id: entity, status,
      work_through_date: '2026-11-30', transaction_ids: [1], occurrence_ids: [], ledger_fingerprint: fingerprint, sent_invoice_id: null,
      totals: { preview: frozen.printable(detail), lines: { 1: [lineHash, null, null] }, logoKey: null, defaultLogo: true } });
   const setup = () => {
      const seen = { fingerprint: [], commit: [] };
      const db = buildStubDb({
         statement_drafts: [draft(1, 'approved'), draft(2, 'discarded'), draft(3, 'approved', 4)],
         'public.billing_entities': [{ account_id: 1, billing_entity_id: 3, name: 'Main', active: true, is_default: true },
            { account_id: 1, billing_entity_id: 4, name: 'Other', active: true, is_default: false }],
         customers: [{ account_id: 1, customer_id: 5 }], financial_requests: [], client_integrity_flags: [], customer_invoices: []
      }, sql => (sql.startsWith('SELECT now()::') ? { rows: [{ ts: today }] } : undefined));
      return { db, seen, service: load(seen) };
   };
   const status = (db, draftId) => db._store.statement_drafts.find(d => d.draft_id === draftId).status;

   it('sends an approved draft with no business selected, issuing under the draft\'s own business', async () => {
      const { db, seen, service } = setup();
      assert.equal(scope.current(), null);
      const result = await service.send(db, 1, 7, [1], key);
      assert.equal(result.status, 200);
      assert.equal(result.drafts[0].status, 'sent');
      assert.equal(result.drafts[0].invoiceId, 501);
      assert.deepEqual(db._store.statement_drafts[0], { ...db._store.statement_drafts[0], status: 'sent', sent_invoice_id: 501 });
      assert.deepEqual(seen.commit, [3]);
      assert.ok(seen.fingerprint.length && seen.fingerprint.every(e => e === 3));
      assert.equal(scope.current(), null);
   });

   it('replaying the Idempotency-Key with no business selected returns the recorded result and issues once', async () => {
      const { db, seen, service } = setup();
      const first = await service.send(db, 1, 7, [1], key);
      const again = await service.send(db, 1, 7, [1], key);
      assert.deepEqual(again, first);
      assert.deepEqual(seen.commit, [3]);
      assert.equal(db._store.financial_requests.length, 2);
   });

   it('sends drafts of different businesses in one unscoped request, each under its own business', async () => {
      const { db, seen, service } = setup();
      const result = await service.send(db, 1, 7, [1, 3], key);
      assert.equal(result.status, 200);
      assert.deepEqual(result.drafts.map(r => r.status), ['sent', 'sent']);
      assert.deepEqual(seen.commit, [3, 4]);
   });

   it('a selected business that does not own the draft is 404 and reserves nothing', async () => {
      const { db, seen, service } = setup();
      await assert.rejects(scope.run(4, () => service.send(db, 1, 7, [1], key)), { statusCode: 404 });
      await assert.rejects(scope.run(3, () => service.send(db, 1, 7, [1, 3], key)), { statusCode: 404 });
      assert.equal(db._store.financial_requests.length, 0);
      assert.equal(status(db, 1), 'approved');
      assert.deepEqual(seen.commit, []);
   });

   it('a selected business that owns the draft still sends it', async () => {
      const { db, service } = setup();
      const result = await scope.run(3, () => service.send(db, 1, 7, [1], key));
      assert.equal(result.drafts[0].status, 'sent');
   });

   it('an unknown draft is 404 with no business selected', async () => {
      const { db, service } = setup();
      await assert.rejects(service.send(db, 1, 7, [99], key), { statusCode: 404 });
   });

   it('refuses a discarded draft with no business selected and issues nothing', async () => {
      const { db, seen, service } = setup();
      const result = await service.send(db, 1, 7, [2], key);
      assert.equal(result.status, 409);
      assert.equal(result.drafts[0].status, 'refused');
      assert.equal(result.drafts[0].message, 'Draft was discarded.');
      assert.equal(status(db, 2), 'discarded');
      assert.deepEqual(seen.commit, []);
   });

   it('is 404 when a draft changes business after it was reserved', async () => {
      const { db, seen, service } = setup();
      const transaction = db.transaction.bind(db);
      let reservations = 0;
      // Reassign the draft right after the reservation transaction commits.
      db.transaction = async (...args) => {
         const out = await transaction(...args);
         if (++reservations === 1) db._store.statement_drafts.find(d => d.draft_id === 1).billing_entity_id = 4;
         return out;
      };
      await assert.rejects(service.send(db, 1, 7, [1], key), { statusCode: 404 });
      assert.deepEqual(seen.commit, []);
      assert.equal(status(db, 1), 'approved');
   });

   it('still requires a positive id for a selected business and an Idempotency-Key', async () => {
      const { db, service } = setup();
      await assert.rejects(scope.run('abc', () => service.send(db, 1, 7, [1], key)), { statusCode: 400 });
      await assert.rejects(service.send(db, 1, 7, [1], 'not-a-uuid'), { statusCode: 400 });
   });
});
