'use strict';
// Domino guard at the two doors that issue statements: the finalize write (rechecked under the
// customer locks, after pricing) and sending a prepared draft. Dummy data, stub database.
const { randomUUID } = require('crypto');
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const root = '../../../src/endpoints/invoice/';
const today = '2026-07-30';
const REFUSAL = code => `Integrity check failed: ${code}. Open Explain this account to fix, or an admin can acknowledge with a reason.`;

// Load a module with only its external I/O replaced. Restore Node's module cache immediately.
function isolated(entry, substitutes) {
   const pathname = require.resolve(entry), original = require.cache[pathname], restore = [];
   try {
      for (const [key, replacement] of Object.entries(substitutes)) {
         const p = require.resolve(key);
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

const flag = o => ({ flag_id: 1, account_id: 1, billing_entity_id: 3, customer_id: 7, code: 'three_view_drift', detail: '{}', ...o });

describe('finalize refuses a client flagged while the statement was being priced', () => {
   const orchestrator = () => isolated(root + 'invoiceDataInsertions/dataInsertionOrchestrator', {
      [root + '../../pdfCreator/zipOrchestrator']: { createAndSaveZip: async () => 'fixture.pdf' }
   });
   const details = () => [{ customer_id: 7, invoiceTotal: 20, invoiceNumber: 'INV-2026-00001', dueDate: today,
      customerContactInformation: { customer_info_id: 8, account_id: 1 } }];
   const files = () => [{ metadata: { customerID: 7, displayName: 'Fixture' } }];
   const world = extra => buildStubDb({ customers: [{ account_id: 1, customer_id: 7 }, { account_id: 1, customer_id: 8 }], accounts: [{ account_id: 1 }],
      client_integrity_flags: [], statement_drafts: [], customer_invoices: [],
      customer_transactions: [{ account_id: 1, customer_id: 7, transaction_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 20 }], ...extra });

   it('prices, then a flag is committed, then the write transaction refuses with 409 and commits no invoice', async () => {
      const db = world();
      const commit = await orchestrator().prepareInsertion(details(), { account_id: 1 }, files(), 9, { billingDate: today });
      expect(db._store.client_integrity_flags).to.have.length(0); // nothing was open when the run was priced and rendered
      db._store.client_integrity_flags.push(flag());               // the domino guard's check lands here
      const error = await caught(db.transaction(commit));
      expect(error).to.include({ statusCode: 409, code: 'INTEGRITY_FLAG_OPEN' });
      expect(error.message).to.equal(REFUSAL('three_view_drift'));
      expect(error.customerIds).to.deep.equal([7]);
      expect(db._store.customer_invoices).to.deep.equal([]);
      expect(db._store.customer_transactions[0].customer_invoice_id).to.equal(null); // the work is still unbilled
   });

   it('takes the customer row lock first, so a flag that is mid-write is either seen or waits for the issuance', async () => {
      const db = world();
      const commit = await orchestrator().prepareInsertion(details(), { account_id: 1 }, files(), 9, { billingDate: today });
      db._store.client_integrity_flags.push(flag());
      await caught(db.transaction(commit));
      const order = db._calls.queries.map(q => (q.table === 'customers' && q.forUpdate ? 'lock' : q.table === 'client_integrity_flags' ? 'flags' : q.table));
      expect(order.indexOf('lock')).to.be.greaterThan(-1);
      expect(order.indexOf('lock')).to.be.lessThan(order.indexOf('flags')); // the recheck comes after the lock
   });

   it('a statement issued after the activation boundary with no frozen issue opens statement_lines_mismatch, and that flag refuses finalize', async () => {
      const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');
      const flags = require('../../../src/endpoints/accountAudit/integrity/integrity-flags');
      // Balanced arithmetic, but no record of what was billed although the current code always freezes one.
      const missingIssue = { customer_invoice_id: 40, parent_invoice_id: null, customer_id: 7, entity_id: 3, invoice_number: 'INV-2026-00040',
         invoice_date: '2026-07-01', created_at_exact: '2026-07-01 10:00:00.000000', total_charges: 20, total_write_offs: 0,
         has_issue: false, after_activation: true, cutover_source: false, stamped_lines_total: 20, stamped_line_count: 1, stamped_fractional_count: 0 };
      const facts = { engine: { invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 }, audit: { totals: { audit_balance: 0, outstanding_invoices: 0 } }, ar: 0, lines: [] };
      expect(checks.evaluate({ ...facts, statements: [{ ...missingIssue, after_activation: false }] }).failures).to.deep.equal([]); // history before the boundary never flags
      const result = checks.evaluate({ ...facts, statements: [missingIssue] });
      expect(result.failures.map(f => f.code)).to.deep.equal(['statement_lines_mismatch']);
      expect(result.failures[0].detail.statements).to.deep.equal([{ invoiceId: 40, number: 'INV-2026-00040', gap: 0, reason: 'missing_issue' }]);

      const db = world();
      const applied = await flags.applyResults(db, { accountId: 1, entityId: 3, customerId: 7, ...result });
      expect(applied.created.map(f => f.code)).to.deep.equal(['statement_lines_mismatch']);
      const commit = await orchestrator().prepareInsertion(details(), { account_id: 1 }, files(), 9, { billingDate: today });
      const error = await caught(db.transaction(commit));
      expect(error).to.include({ statusCode: 409, code: 'INTEGRITY_FLAG_OPEN' });
      expect(error.message).to.equal(REFUSAL('statement_lines_mismatch'));
      expect(db._store.customer_invoices).to.deep.equal([]);
   });

   it('does not stop a client with no open flag, a resolved flag, or a flag on another client or business', async () => {
      // A waiting draft makes the next guard speak, which proves the flag check let the run through.
      const draft = { draft_id: 5, account_id: 1, billing_entity_id: 3, customer_id: 7, status: 'prepared' };
      for (const flags of [[], [flag({ resolved_at: new Date(), resolution_reason: 'Reviewed' })], [flag({ customer_id: 8 })]]) {
         const db = world({ statement_drafts: [draft], client_integrity_flags: flags });
         const commit = await orchestrator().prepareInsertion(details(), { account_id: 1 }, files(), 9, { billingDate: today });
         const error = await caught(db.transaction(commit));
         expect(error.message).to.equal('This client has a statement waiting for approval. Send or discard it first.');
      }
   });
});

describe('sending a prepared draft for a flagged client', () => {
   const service = () => isolated(root + 'statementDrafts/service', {
      [root + 'billingDate']: { billingDateToday: () => today },
      [root + '../billingEntities/entities-service']: { lockAccount: async () => {} },
      [root + '../billingEntities/entity-context']: { requireEntity: async () => {}, run: async (_entityId, fn) => fn(), current: () => draft.billing_entity_id },
      [root + '../billingEntities/invoice-entity']: { letterhead: async () => ({ account_id: 1, account_company_logo: Buffer.from([137, 80, 78, 71]), entity_letterhead: { is_default: true } }) },
      [root + '../account/account-service']: { getAccount: async () => [{}] },
      [root + '../timesheets/internal-customers']: { loadInternalCustomerIds: async () => new Set() },
      [root + '../recurringCustomer/recurring-billing']: { assertReady: async () => {} },
      [root + 'invoice-service']: { getParentsOnDate: async () => [], getLedgerFingerprint: async () => ({ 7: 'fp' }) },
      // Pricing is where an unflagged send would go next: reaching it is how the tests see that the flag guard let the send through.
      [root + 'createInvoice/createInvoiceQueries']: { fetchStatementInputs: async () => { throw new Error('reached pricing'); } },
      [root + '../../utils/createAndSavePDFs']: { createPDFInvoices: async () => [] },
      [root + 'invoiceDataInsertions/dataInsertionOrchestrator']: { prepareInsertion: async () => { throw new Error('reached the commit'); } }
   });
   const draft = { draft_id: 11, account_id: 1, billing_entity_id: 3, customer_id: 7, status: 'prepared', work_through_date: today,
      transaction_ids: [1], occurrence_ids: [], totals: { preview: { invoiceTotal: 20 } }, sent_invoice_id: null };
   // The single clock query the send makes before it prices.
   const world = flags => buildStubDb({ customers: [{ account_id: 1, customer_id: 7 }], statement_drafts: [draft], financial_requests: [],
      customer_invoices: [], client_integrity_flags: flags }, sql => (sql.startsWith('SELECT now()::') ? { rows: [{ ts: today }] } : undefined));

   it('refuses through send() with the standard message and leaves the draft unsent', async () => {
      const db = world([flag()]);
      const result = await service().send(db, 1, 9, [11], randomUUID());
      expect(result.status).to.equal(409);
      expect(result.drafts).to.have.length(1);
      expect(result.drafts[0]).to.include({ draftId: 11, customerId: 7, status: 'refused' });
      expect(result.drafts[0].message).to.equal(REFUSAL('three_view_drift'));
      expect(db._store.statement_drafts[0]).to.include({ status: 'prepared', sent_invoice_id: null });
      expect(db._store.customer_invoices).to.deep.equal([]);
   });

   it('sends again once an admin acknowledges the flag: the refusal is not remembered against the draft', async () => {
      const db = world([flag()]);
      const first = await service().send(db, 1, 9, [11], randomUUID());
      expect(first.drafts[0].status).to.equal('refused');
      Object.assign(db._store.client_integrity_flags[0], { resolved_at: new Date(), resolved_by_user_id: 3, resolution_reason: 'Reviewed with accountant' });
      // With the flag resolved the send proceeds past the guard to pricing (stubbed to stop there).
      const second = await caught(service().send(db, 1, 9, [11], randomUUID()));
      expect(second && second.message).to.equal('reached pricing');
   });
});
