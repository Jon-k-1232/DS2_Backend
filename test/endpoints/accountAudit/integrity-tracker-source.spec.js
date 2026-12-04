'use strict';
// Invariant 3 (tracker-sourced work keeps its source) must not fire on ordinary manual work.
// Manual transactions also write an ai_category_training_examples row, but with a NULL timesheet_entry_id.
const { buildFakeDb } = require('../transactions/_fakeDb');
const shared = require('../../../src/endpoints/transactions/sharedTransactionFunctions');
const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');
const queries = require('../../../src/endpoints/accountAudit/explain/explain-queries');

const job = () => ({ customer_job_id: 501, account_id: 1, customer_id: 100, parent_job_id: null, current_job_total: 0, is_job_complete: false,
   is_quote: false, job_status: null, job_type_id: 1, job_quote_amount: 0, agreed_job_amount: 0, created_by_user_id: 21, notes: null });
const payload = overrides => ({ accountID: 1, customerID: 100, customerJobID: 501, loggedForUserID: 21, selectedGeneralWorkDescriptionID: 7,
   detailedJobDescription: 'Manual entry', transactionDate: '2026-04-01', transactionType: 'charge', quantity: 1, unitCost: 100, totalTransaction: 100,
   isTransactionBillable: true, isInAdditionToMonthlyCharge: false, loggedByUserID: 21, note: '', ...overrides });
const fixture = () => buildFakeDb({ users: [{ user_id: 21, account_id: 1 }], customer_general_work_descriptions: [{ general_work_description_id: 7, account_id: 1 }],
   customers: [{ customer_id: 100, account_id: 1 }], customer_jobs: [job()], customer_transactions: [], customer_retainers_and_prepayments: [], customer_payments: [] });

describe('tracker source evidence (invariant 3)', () => {
   it('a manual transaction made through the normal write helper leaves a training example with no tracker entry, so it never counts as lost', async () => {
      const db = fixture();
      const created = await shared.addNewTransaction(db, payload());
      const examples = db._store.ai_category_training_examples || [];
      expect(examples, 'the helper recorded its category training example').to.have.length(1);
      expect(examples[0]).to.include({ transaction_id: created.transaction_id, timesheet_entry_id: null });
      expect(created.source_timesheet_entry_id == null).to.equal(true);

      // What the loader derives from those rows: only an example naming a real tracker entry is evidence of tracker origin.
      const evidence = examples.filter(e => e.transaction_id === created.transaction_id && e.timesheet_entry_id != null).map(e => e.timesheet_entry_id);
      const line = { transaction_id: created.transaction_id, after_branch: true, source_timesheet_entry_id: created.source_timesheet_entry_id ?? null,
         tracker_link_entry_ids: evidence.length ? evidence : null };
      expect(line.tracker_link_entry_ids).to.equal(null);
      expect(checks.trackerSourceFailure([line])).to.equal(null);
   });

   it('a tracker-sourced transaction whose source was dropped IS reported, and one that keeps (or matches) its source is not', () => {
      const lost = { transaction_id: 9, after_branch: true, source_timesheet_entry_id: null, tracker_link_entry_ids: [31] };
      expect(checks.trackerSourceFailure([lost])).to.deep.equal({ transactionIds: [9], count: 1 });
      expect(checks.trackerSourceFailure([{ ...lost, source_timesheet_entry_id: 31 }])).to.equal(null);
      expect(checks.trackerSourceFailure([{ ...lost, source_timesheet_entry_id: 32 }])).to.deep.equal({ transactionIds: [9], count: 1 });
   });

   it('the loader asks for examples that name an existing tracker entry, matched to the transaction and account', async () => {
      let sql = '';
      await queries.loadLines({ raw: async text => { sql = text; return { rows: [] }; } }, 9001, [7]);
      expect(sql).to.include('JOIN public.ai_category_training_examples a ON a.account_id=l.account_id AND a.transaction_id=l.transaction_id');
      expect(sql).to.include('JOIN public.timesheet_entries te ON te.account_id=a.account_id AND te.timesheet_entry_id=a.timesheet_entry_id');
      expect(sql).to.include('AS tracker_link_entry_ids');
   });

   describe('provenance that survives a failed training-example insert', () => {
      // The writer logs the training example in a savepoint and swallows a failure (sharedTransactionFunctions
      // recordCategoryTrainingExample), so a tracker posting can commit with NO training example. The
      // transaction's own audited insert image still names the source it was created with.
      let sql = '', bindings = [];
      before(async () => {
         await queries.loadLines({ raw: async (text, b) => { sql = text; bindings = b; return { rows: [] }; } }, 9001, [7, 8], { trackerSince: '2026-11-01 00:00:00' });
      });

      it('the loader unions the training examples with the audited insert images of the listed clients, through the customer index', () => {
         expect(sql).to.include('JOIN public.audit_events v ON v.account_id=l.account_id AND v.entity_id=l.transaction_id::text');
         expect(sql).to.include("WHERE v.customer_id = ANY(?::int[]) AND v.entity='customer_transactions' AND v.action='insert'");
         expect(sql).to.include('UNION ALL SELECT transaction_id, entry_id FROM audited WHERE entry_id IS NOT NULL');
         expect(sql).to.include('array_agg(DISTINCT e.entry_id ORDER BY e.entry_id)');
         expect(sql).to.include('GROUP BY e.transaction_id');
         expect(bindings.slice(0, 2)).to.deep.equal([9001, [7, 8]]); // one scan for the whole list, not one per transaction
      });

      it('a posting with no training example but an audited insert source is still tracked, so a cleared source is reported', () => {
         // What the loader returns for it: the audit image supplies the entry id, the current source is gone.
         const cleared = { transaction_id: 9, after_branch: true, source_timesheet_entry_id: null, tracker_link_entry_ids: [31] };
         expect(checks.trackerSourceFailure([cleared])).to.deep.equal({ transactionIds: [9], count: 1 });
         // ...a changed source is reported too, an intact one is not.
         expect(checks.trackerSourceFailure([{ ...cleared, source_timesheet_entry_id: 32 }])).to.deep.equal({ transactionIds: [9], count: 1 });
         expect(checks.trackerSourceFailure([{ ...cleared, source_timesheet_entry_id: 31 }])).to.equal(null);
      });

      it('a posting whose training insert failed AND whose source was later cleared fails the check end to end', async () => {
         const result = checks.evaluate({ engine: { invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 }, audit: { totals: { audit_balance: 0, outstanding_invoices: 0 } }, ar: 0,
            statements: [], lines: [{ transaction_id: 9, customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 10, customer_job_id: 5,
               job_entity_id: null, category_entity_id: null, rule_reasons: [], tracker_reasons: [], source_timesheet_entry_id: null, tracker_link_entry_ids: [31], after_branch: true }] });
         expect(result.failures.map(f => f.code)).to.deep.equal(['tracker_source_lost']);
      });
   });

   it('only work created at or after the activation boundary is held to the tracker-source invariant', () => {
      const lost = { transaction_id: 9, source_timesheet_entry_id: null, tracker_link_entry_ids: [31] };
      expect(checks.trackerSourceFailure([{ ...lost, after_branch: false }]), 'work created before the guard existed').to.equal(null);
      expect(checks.trackerSourceFailure([{ ...lost, after_branch: true }])).to.not.equal(null);
      const facts = { engine: { invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 }, audit: { totals: { audit_balance: 0, outstanding_invoices: 0 } }, ar: 0, statements: [] };
      const lineOf = o => ({ customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 5, customer_job_id: null,
         job_entity_id: null, category_entity_id: null, rule_reasons: [], tracker_reasons: [], ...lost, ...o });
      expect(checks.evaluate({ ...facts, lines: [lineOf({ after_branch: false })] }).failures).to.deep.equal([]);
      expect(checks.evaluate({ ...facts, lines: [lineOf({ after_branch: true })] }).failures.map(f => f.code)).to.deep.equal(['tracker_source_lost']);
   });
});
