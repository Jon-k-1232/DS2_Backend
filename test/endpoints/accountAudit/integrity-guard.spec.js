'use strict';
// Domino guard: queue (debounce, concurrency), invariants and their coverage, flag lifecycle,
// the business list, nightly check, migration text.
const fs = require('fs');
const path = require('path');
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const { createIntegrityQueue } = require('../../../src/endpoints/accountAudit/integrity/integrity-queue');
const flags = require('../../../src/endpoints/accountAudit/integrity/integrity-flags');
const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');
const auditSvc = require('../../../src/endpoints/accountAudit/account-audit-service');
const explainService = require('../../../src/endpoints/accountAudit/explain/explain-service');
const queries = require('../../../src/endpoints/accountAudit/explain/explain-queries');

const tick = () => new Promise(resolve => setImmediate(resolve));
const fakeTimers = () => {
   const timers = [];
   return { timers, setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; }, clearTimer: t => { t.cleared = true; } };
};
const quiet = async fn => {
   const warn = console.warn, error = console.error;
   console.warn = () => {}; console.error = () => {};
   try { return await fn(); } finally { console.warn = warn; console.error = error; }
};

describe('domino guard: debounce and concurrency', () => {
   it('debounces per client for 2 s and runs only the last trigger', async () => {
      const { timers, setTimer, clearTimer } = fakeTimers();
      const ran = [];
      const queue = createIntegrityQueue({ run: async job => { ran.push(job.customerId); }, setTimer, clearTimer });
      queue.schedule({ accountId: 1, customerId: 7 });
      queue.schedule({ accountId: 1, customerId: 7 });
      queue.schedule({ accountId: 1, customerId: 7 });
      expect(timers.map(t => t.ms)).to.deep.equal([2000, 2000, 2000]);
      expect(timers.map(t => t.cleared)).to.deep.equal([true, true, false]);
      expect(queue.pending()).to.equal(1);
      expect(ran).to.deep.equal([]); // nothing ran inline: scheduling never waits on a check
      timers[2].fn();
      await queue.flush();
      expect(ran).to.deep.equal([7]);
      expect(queue.pending()).to.equal(0);
   });

   it('keeps different clients separate and rejects ids that are not positive integers', () => {
      const { timers, setTimer, clearTimer } = fakeTimers();
      const queue = createIntegrityQueue({ run: async () => {}, setTimer, clearTimer });
      expect(queue.schedule({ accountId: 1, customerId: 7 })).to.equal(true);
      expect(queue.schedule({ accountId: 1, customerId: 8 })).to.equal(true);
      expect(queue.schedule({ accountId: 1, customerId: 0 })).to.equal(false);
      expect(queue.schedule({ accountId: 'x', customerId: 7 })).to.equal(false);
      expect(queue.pending()).to.equal(2);
      expect(timers.every(t => !t.cleared)).to.equal(true);
   });

   it('runs one check at a time per account, while other accounts proceed', async () => {
      const { timers, setTimer, clearTimer } = fakeTimers();
      const started = [], release = {};
      const queue = createIntegrityQueue({
         run: job => new Promise(resolve => { started.push(`${job.accountId}:${job.customerId}`); release[`${job.accountId}:${job.customerId}`] = resolve; }),
         setTimer, clearTimer
      });
      queue.schedule({ accountId: 1, customerId: 7 });
      queue.schedule({ accountId: 1, customerId: 8 });
      queue.schedule({ accountId: 2, customerId: 9 });
      timers.forEach(t => t.fn());
      await tick();
      expect(started).to.deep.equal(['1:7', '2:9']); // 1:8 waits behind 1:7; account 2 is not blocked
      release['1:7']();
      await tick();
      expect(started).to.deep.equal(['1:7', '2:9', '1:8']);
      release['2:9'](); release['1:8']();
      await queue.flush();
      expect(queue.stats.maxConcurrentPerAccount).to.equal(1);
      expect(queue.stats.finished).to.equal(3);
   });

   it('reports a failing check and never throws it into the caller', async () => {
      const { timers, setTimer, clearTimer } = fakeTimers();
      const errors = [];
      const queue = createIntegrityQueue({ run: async () => { throw new Error('boom'); }, onError: e => errors.push(e.message), setTimer, clearTimer });
      queue.schedule({ accountId: 1, customerId: 7 });
      timers[0].fn();
      await queue.flush();
      expect(errors).to.deep.equal(['boom']);
      expect(queue.stats.failed).to.equal(1);
      // the account's chain is still usable afterwards
      queue.schedule({ accountId: 1, customerId: 8 });
      await queue.flush();
      expect(queue.stats.started).to.equal(2);
   });

   it('merges the businesses named by successive triggers for one client into the single debounced check', async () => {
      const { timers, setTimer, clearTimer } = fakeTimers();
      const jobs = [];
      const queue = createIntegrityQueue({ run: async job => { jobs.push(job); }, setTimer, clearTimer });
      queue.schedule({ accountId: 1, customerId: 7, entityIds: [2] });
      queue.schedule({ accountId: 1, customerId: 7, entityIds: [3, 2] });
      timers[1].fn();
      await queue.flush();
      expect(jobs).to.have.length(1);
      expect(jobs[0].entityIds).to.deep.equal([2, 3]);
   });

   it('runs a sweep job on the same per-account chain as the after-write checks, never beside them', async () => {
      const { timers, setTimer, clearTimer } = fakeTimers();
      let running = 0, peak = 0;
      const order = [];
      const queue = createIntegrityQueue({
         run: async job => { running++; peak = Math.max(peak, running); order.push(job.customerId); await tick(); await tick(); running--; return { created: [], customerId: job.customerId }; },
         setTimer, clearTimer
      });
      queue.schedule({ accountId: 1, customerId: 7 });
      timers[0].fn();                                     // an after-write check starts
      const sweep = queue.runNow({ accountId: 1, customerId: 8 }); // the nightly sweep arrives while it runs
      const other = queue.runNow({ accountId: 2, customerId: 9 });
      expect((await sweep).customerId).to.equal(8);       // runNow resolves with the job's own result
      await other;
      expect(peak).to.equal(2);                           // accounts 1 and 2 overlap with each other...
      expect(order.indexOf(7)).to.be.lessThan(order.indexOf(8)); // ...but account 1 ran 7 before 8, one at a time
      expect(queue.stats.maxConcurrentPerAccount).to.equal(1);
   });

   it('runNow rejects with the check\'s failure yet leaves the chain usable', async () => {
      const queue = createIntegrityQueue({ run: async job => { if (job.customerId === 7) throw new Error('boom'); return 'ok'; } });
      expect((await caught(queue.runNow({ accountId: 1, customerId: 7 }))).message).to.equal('boom');
      expect(await queue.runNow({ accountId: 1, customerId: 8 })).to.equal('ok');
      expect((await caught(queue.runNow({ accountId: 1, customerId: 0 }))).message).to.match(/Invalid integrity job/);
   });
});

describe('domino guard: queueing needs the application database', () => {
   const originalEnv = process.env.DS2_INTEGRITY_CHECKS;
   afterEach(() => { if (originalEnv === undefined) delete process.env.DS2_INTEGRITY_CHECKS; else process.env.DS2_INTEGRITY_CHECKS = originalEnv; });

   it('does not queue while running under the test environment unless switched on', () => {
      delete process.env.DS2_INTEGRITY_CHECKS;
      expect(checks.enabled()).to.equal(false);
      expect(checks.queueClientCheck(9001, 7)).to.equal(false);
   });

   it('arms a check once it has a database handle (startup useDb), not only after an HTTP write supplies one', () => {
      process.env.DS2_INTEGRITY_CHECKS = 'true';
      const armed = [];
      const queue = checks.getQueue();
      const original = queue.schedule;
      queue.schedule = job => { armed.push(job); return true; };
      try {
         checks.useDb({ marker: 'app-db' });
         expect(checks.queueClientCheck(9001, 7, null, [2])).to.equal(true); // no db passed: the startup handle is used
         expect(armed).to.deep.equal([{ accountId: 9001, customerId: 7, entityIds: [2] }]);
      } finally { queue.schedule = original; }
   });
});

describe('domino guard: invariants', () => {
   const line = o => ({ transaction_id: 1, customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 100,
      customer_job_id: 50, job_entity_id: null, category_entity_id: null, rule_reasons: [], tracker_reasons: [], source_timesheet_entry_id: null,
      tracker_link_entry_ids: null, after_branch: true, ...o });
   const audit = (balance, outstanding) => ({ totals: { audit_balance: balance, outstanding_invoices: outstanding } });

   it('1. three views agree: returns nothing when engine, audit and AR match', () => {
      expect(checks.threeViewDrift({ engine: { invoiceTotal: 500, outstanding: 300 }, audit: audit(500, 300), ar: 300 })).to.equal(null);
   });
   it('1. compares the audit with the engine BEFORE held credit: $100 due with $30 credit applied is not drift', () => {
      expect(checks.threeViewDrift({ engine: { invoiceTotal: 70, preCreditTotal: 100, outstanding: 0 }, audit: audit(100, 0), ar: 0 })).to.equal(null);
   });
   it('1. names each view that disagrees and by how much', () => {
      const drift = checks.threeViewDrift({ engine: { invoiceTotal: 500, outstanding: 300 }, audit: audit(450, 250), ar: 200 });
      expect(drift.diffs).to.deep.equal({ engine_vs_audit: -50, audit_outstanding_vs_engine: -50, ar_vs_engine: -100 });
      expect(checks.threeViewDrift({ engine: { invoiceTotal: 500, outstanding: 300 }, audit: audit(500, 300), ar: 250 }).diffs).to.deep.equal(
         { engine_vs_audit: 0, audit_outstanding_vs_engine: 0, ar_vs_engine: -50 });
   });
   it('1. does not compare when a view is missing (that is "not checked", never "agreeing")', () => {
      expect(checks.threeViewDrift({ engine: null, audit: audit(1, 1), ar: 5 })).to.equal(null);
      expect(checks.threeViewDrift({ engine: { invoiceTotal: 9, outstanding: 9 }, audit: audit(1, 1), ar: null })).to.equal(null);
   });
   it('2. an unbilled billable line on a job the business may not bill fails; a billed one does not', () => {
      expect(checks.wrongBusinessFailure([line({ job_entity_id: 2 })])).to.include({ count: 1, amount: 100 });
      expect(checks.wrongBusinessFailure([line({ customer_invoice_id: 3, job_entity_id: 2 })])).to.equal(null);
      expect(checks.wrongBusinessFailure([line({ job_entity_id: 1 })])).to.equal(null);
   });
   it('3. a tracker-sourced line created after the branch must keep its source, proven by a real tracker entry', () => {
      const lost = line({ tracker_link_entry_ids: [44] });
      expect(checks.trackerSourceFailure([lost])).to.deep.equal({ transactionIds: [1], count: 1 });
      expect(checks.trackerSourceFailure([{ ...lost, source_timesheet_entry_id: 44 }])).to.equal(null);
      expect(checks.trackerSourceFailure([{ ...lost, source_timesheet_entry_id: 45 }])).to.deep.equal({ transactionIds: [1], count: 1 }); // a different entry
      expect(checks.trackerSourceFailure([{ ...lost, after_branch: false }])).to.equal(null);
   });
   it('3. manual work is never mistaken for a lost tracker source: its training example has no tracker entry', () => {
      expect(checks.trackerSourceFailure([line()])).to.equal(null);                         // no training example at all
      expect(checks.trackerSourceFailure([line({ tracker_link_entry_ids: [] })])).to.equal(null); // example with a NULL timesheet_entry_id
   });
   it('4. a statement issued by the current code must have lines plus folded write-offs equal to its charges', () => {
      const s = { customer_invoice_id: 1, parent_invoice_id: null, customer_id: 7, entity_id: 1, invoice_number: 'INV-1', total_charges: 150, total_write_offs: 0,
         has_issue: true, stamped_lines_total: 100, frozen_lines_total: 100, folded_writeoffs: 0 };
      const billed = [line({ customer_invoice_id: 1, total_transaction: 100 })];
      expect(checks.statementLinesFailure([s], billed)).to.deep.equal({ statements: [{ invoiceId: 1, number: 'INV-1', gap: 50, failed: ['charges'] }], count: 1 });
      expect(checks.statementLinesFailure([{ ...s, total_charges: 100 }], billed)).to.equal(null);
      expect(checks.statementLinesFailure([{ ...s, total_charges: 100, total_write_offs: -10 }], billed)).to.equal(null); // a shown write-off is not charges
      expect(checks.statementLinesFailure([{ ...s, has_issue: false }], billed)).to.equal(null); // a historical statement is explained, never flagged
   });
   it('4. a statement with a priced issue that was issued BEFORE the activation boundary never opens a flag, however far off it is', () => {
      const old = { customer_invoice_id: 1, parent_invoice_id: null, customer_id: 7, entity_id: 1, invoice_number: 'INV-1', total_charges: 150, total_write_offs: 0,
         has_issue: true, stamped_lines_total: 100, frozen_lines_total: 100, folded_writeoffs: 0, after_activation: false };
      const billed = [line({ customer_invoice_id: 1, total_transaction: 100 })];
      expect(checks.statementLinesFailure([old], billed)).to.equal(null);
      expect(checks.statementLinesFailure([{ ...old, after_activation: true }], billed)).to.deep.include({ count: 1 });
      const facts = { engine: { invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 }, audit: audit(0, 0), ar: 0, lines: billed };
      expect(checks.evaluate({ ...facts, statements: [old] }).failures).to.deep.equal([]);
      expect(checks.evaluate({ ...facts, statements: [{ ...old, after_activation: true }] }).failures.map(f => f.code)).to.deep.equal(['statement_lines_mismatch']);
   });
   it('evaluate() collects every failed invariant with its code and reports what it checked', () => {
      const out = checks.evaluate({ engine: { invoiceTotal: 10, outstanding: 0 }, audit: audit(20, 0), ar: 0,
         lines: [line({ job_entity_id: 2 }), line({ transaction_id: 2, tracker_link_entry_ids: [9] })], statements: [] });
      expect(out.failures.map(f => f.code)).to.deep.equal(['three_view_drift', 'unbilled_wrong_business_job', 'tracker_source_lost']);
      expect(out.checked).to.deep.equal(checks.CHECKED);
      expect(checks.evaluate({ engine: { invoiceTotal: 5, outstanding: 0 }, audit: audit(5, 0), ar: 0, lines: [], statements: [] }))
         .to.deep.equal({ failures: [], checked: checks.CHECKED });
   });
   it('evaluate() does not count the three-view invariant as checked when the engine or AR view could not be read', () => {
      const base = { audit: audit(20, 0), lines: [], statements: [] };
      const noEngine = checks.evaluate({ ...base, engine: null, ar: 0 });
      expect(noEngine.checked).to.not.include('three_view_drift');
      expect(noEngine.checked).to.include.members(['unbilled_wrong_business_job', 'tracker_source_lost', 'statement_lines_mismatch']);
      const noAr = checks.evaluate({ ...base, engine: { invoiceTotal: 10, outstanding: 0 }, ar: null });
      expect(noAr.checked).to.not.include('three_view_drift');
      expect(noAr.failures).to.deep.equal([]);
      expect(checks.evaluate({ ...base, engine: null, ar: null, lines: undefined, statements: undefined }).checked).to.deep.equal([]);
   });
});

describe('domino guard: a view that cannot be read never clears or opens a flag', () => {
   const SCOPE = { accountId: 9001, entityId: 1, customerId: 7 };
   const originals = { getCustomer: auditSvc.getCustomer, readScope: explainService.readScope, computeEngine: explainService.computeEngine,
      arOutstanding: explainService.arOutstanding, loadLines: queries.loadLines, loadStatements: queries.loadStatements };
   const rows = { invoices: [], payments: [], writeoffs: [], transactions: [], retainers: [], retainerEvents: [], corrections: [] };
   const engine = (total, outstanding = 0) => ({ invoiceTotal: total, preCreditTotal: total, outstanding, heldCreditAvailable: 0, heldCreditApplied: 0 });
   let db;
   beforeEach(() => {
      db = buildStubDb({ customers: [{ customer_id: 7, account_id: 9001 }], client_integrity_flags: [] });
      auditSvc.getCustomer = async () => ({ customer_id: 7 });
      explainService.readScope = async () => rows;
      queries.loadLines = async () => [];
      queries.loadStatements = async () => [];
   });
   afterEach(() => {
      auditSvc.getCustomer = originals.getCustomer;
      Object.assign(explainService, { readScope: originals.readScope, computeEngine: originals.computeEngine, arOutstanding: originals.arOutstanding });
      Object.assign(queries, { loadLines: originals.loadLines, loadStatements: originals.loadStatements });
   });

   const apply = async result => flags.applyResults(db, { ...SCOPE, failures: result.failures, checked: result.checked });
   const open = () => db._store.client_integrity_flags.filter(f => !f.resolved_at);

   it('keeps an open three_view_drift flag when the AR view is unavailable, and when the engine view is', async () => {
      explainService.computeEngine = async () => engine(100);
      explainService.arOutstanding = async () => 0;
      await apply(await checks.evaluateClient(db, 9001, 7, 1)); // audit 0 vs engine 100: drift, flag opens
      expect(open().map(f => f.code)).to.deep.equal(['three_view_drift']);

      explainService.computeEngine = async () => engine(0);
      explainService.arOutstanding = async () => { throw new Error('AR read failed'); };
      const arDown = await quiet(() => checks.evaluateClient(db, 9001, 7, 1));
      expect(arDown.checked).to.not.include('three_view_drift');
      await apply(arDown);
      expect(open().map(f => f.code)).to.deep.equal(['three_view_drift']); // still blocking billing

      explainService.computeEngine = async () => { throw new Error('engine read failed'); };
      explainService.arOutstanding = async () => 0;
      const engineDown = await quiet(() => checks.evaluateClient(db, 9001, 7, 1));
      expect(engineDown.checked).to.not.include('three_view_drift');
      await apply(engineDown);
      expect(open().map(f => f.code)).to.deep.equal(['three_view_drift']);
   });

   it('clears the flag only after a check that read all three views and found them in agreement', async () => {
      explainService.computeEngine = async () => engine(100);
      explainService.arOutstanding = async () => 0;
      await apply(await checks.evaluateClient(db, 9001, 7, 1));
      explainService.computeEngine = async () => engine(0);
      const healthy = await checks.evaluateClient(db, 9001, 7, 1);
      expect(healthy.checked).to.include('three_view_drift');
      const applied = await apply(healthy);
      expect(applied.cleared).to.have.length(1);
      expect(open()).to.deep.equal([]);
   });

   it('reads AR for exactly this client and business, through the balance projection, with no search or paging', async () => {
      const balances = require('../../../src/endpoints/payments/receipt-balances');
      const original = balances.readMany;
      const calls = [];
      balances.readMany = async (handle, args) => { calls.push(args); return { 7: { billedCents: 12345 } }; };
      try {
         expect(await explainService.arOutstanding(db, 9001, 7, 3)).to.equal(123.45);
         // Customer 7 is a substring of 70..79, 107, 700..: an aging search could page past it. The projection is asked for [7] only.
         expect(calls).to.deep.equal([{ accountId: 9001, entityId: 3, customerIds: [7] }]);
         balances.readMany = async () => ({});
         expect(await explainService.arOutstanding(db, 9001, 7, 3)).to.equal(0); // AR does not list the client: nothing owed
      } finally { balances.readMany = original; }
   });
});

describe('domino guard: flag lifecycle', () => {
   const SCOPE = { accountId: 9001, entityId: 1, customerId: 7 };
   const REFUSAL = 'Integrity check failed: three_view_drift. Open Explain this account to fix, or an admin can acknowledge with a reason.';
   const fail = [{ code: 'three_view_drift', detail: { diffs: { engine_vs_audit: -50 } } }];
   let db;
   beforeEach(() => { db = buildStubDb({ client_integrity_flags: [], customers: [{ customer_id: 7, account_id: 9001 }] }); });
   const rowsFor = () => db._store.client_integrity_flags;

   it('opens a flag for a failed check and refuses finalize, CSV and draft send with 409 and the standard message', async () => {
      const applied = await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      expect(applied.created).to.have.length(1);
      expect(rowsFor()[0]).to.include({ code: 'three_view_drift', account_id: 9001, billing_entity_id: 1, customer_id: 7 });
      expect(rowsFor()[0].resolved_at).to.equal(undefined);
      const err = await caught(flags.assertNoOpenFlags(db, 9001, [7], 1));
      expect(err.statusCode).to.equal(409);
      expect(err.message).to.equal(REFUSAL);
      expect(err.code).to.equal('INTEGRITY_FLAG_OPEN');
      expect(err.customerIds).to.deep.equal([7]);
      expect(await caught(flags.assertNoOpenFlags(db, 9001, [7, 8], null))).to.have.property('statusCode', 409);
   });

   it('takes the customer row lock before it writes, the same lock finalize holds, so a flag cannot slip past an issuance', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      const locks = db._calls.queries.filter(q => q.table === 'customers' && q.forUpdate);
      expect(locks).to.have.length(1);
      expect(locks[0].filters).to.deep.equal([{ account_id: 9001, customer_id: 7 }]);
   });

   it('blocks only the flagged client and business', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      expect(await caught(flags.assertNoOpenFlags(db, 9001, [7], 2))).to.equal(null);
      expect(await caught(flags.assertNoOpenFlags(db, 9001, [8], 1))).to.equal(null);
      expect(await caught(flags.assertNoOpenFlags(db, 9002, [7], 1))).to.equal(null);
   });

   it('keeps one open flag per client, business and code however often the check fails', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      const again = await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      expect(again.created).to.have.length(0);
      expect(rowsFor()).to.have.length(1);
   });

   it('an admin resolves a flag with a reason of 3-500 characters; billing then proceeds', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      const flagId = rowsFor()[0].flag_id;
      for (const bad of [undefined, '', 'ab', '   ', 'x'.repeat(501), 42]) {
         const e = await caught(flags.acknowledge(db, { accountId: 9001, flagId, userId: 3, reason: bad }));
         expect(e && e.statusCode, `reason ${JSON.stringify(bad)}`).to.equal(400);
      }
      expect(rowsFor()[0].resolved_at).to.equal(undefined);
      const saved = await flags.acknowledge(db, { accountId: 9001, flagId, userId: 3, reason: 'Accountant confirmed the figure' });
      expect(saved).to.include({ resolved_by_user_id: 3, resolution_reason: 'Accountant confirmed the figure' });
      expect(saved.resolved_at).to.be.instanceOf(Date);
      expect(await caught(flags.assertNoOpenFlags(db, 9001, [7], 1))).to.equal(null);
      expect((await caught(flags.acknowledge(db, { accountId: 9001, flagId, userId: 3, reason: 'again please' }))).statusCode).to.equal(409);
   });

   it('refuses to acknowledge an unknown flag or another account\'s flag', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      const flagId = rowsFor()[0].flag_id;
      expect((await caught(flags.acknowledge(db, { accountId: 9001, flagId: 999, userId: 3, reason: 'valid reason' }))).statusCode).to.equal(404);
      expect((await caught(flags.acknowledge(db, { accountId: 9002, flagId, userId: 3, reason: 'valid reason' }))).statusCode).to.equal(404);
   });

   it('re-opens on the next failing check after an acknowledgement', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      await flags.acknowledge(db, { accountId: 9001, flagId: rowsFor()[0].flag_id, userId: 3, reason: 'Reviewed with accountant' });
      expect(await caught(flags.assertNoOpenFlags(db, 9001, [7], 1))).to.equal(null);
      const again = await flags.applyResults(db, { ...SCOPE, failures: fail, checked: checks.CHECKED });
      expect(again.created).to.have.length(1);
      expect(rowsFor()).to.have.length(2); // the acknowledged row stays as history
      expect(rowsFor().filter(r => !r.resolved_at)).to.have.length(1);
      expect(await caught(flags.assertNoOpenFlags(db, 9001, [7], 1))).to.have.property('message', REFUSAL);
   });

   it('clears an open flag by itself once the check passes, for checked codes only', async () => {
      await flags.applyResults(db, { ...SCOPE, failures: [...fail, { code: 'tracker_source_lost', detail: {} }], checked: checks.CHECKED });
      const cleared = await flags.applyResults(db, { ...SCOPE, failures: [{ code: 'tracker_source_lost', detail: {} }], checked: checks.CHECKED });
      expect(cleared.cleared).to.have.length(1);
      const drift = rowsFor().find(r => r.code === 'three_view_drift'), source = rowsFor().find(r => r.code === 'tracker_source_lost');
      expect(drift.resolved_at).to.be.instanceOf(Date);
      expect(drift.resolution_reason).to.match(/Cleared automatically/);
      expect(drift.resolved_by_user_id).to.equal(undefined);
      expect(source.resolved_at).to.equal(undefined);
      // a code this run did not evaluate is left alone
      await flags.applyResults(db, { ...SCOPE, failures: [], checked: ['three_view_drift'] });
      expect(rowsFor().find(r => r.code === 'tracker_source_lost').resolved_at).to.equal(undefined);
   });

   it('lists the businesses with an open flag, so deleting the last offending row cannot hide the flag from later checks', async () => {
      await flags.applyResults(db, { ...SCOPE, entityId: 3, failures: [{ code: 'unbilled_wrong_business_job', detail: {} }], checked: checks.CHECKED });
      expect(await flags.openScopes(db, 9001, 7)).to.deep.equal([3]);
      expect(await flags.openScopes(db, 9001, 8)).to.deep.equal([]);
   });

   it('does not block billing when the flag table has not been migrated yet', async () => {
      const missing = () => { const e = new Error('relation "client_integrity_flags" does not exist'); e.code = '42P01'; throw e; };
      const handle = Object.assign(() => ({ where: missing }), { isTransaction: false });
      expect(await caught(flags.assertNoOpenFlags(handle, 9001, [7], 1))).to.equal(null);
   });
});

describe('domino guard: which businesses a check visits', () => {
   it('covers ledger rows, receipts, held credit, obligations and memos, split opening balances, legacy retainers, every business with an open flag, and the business the write named', async () => {
      const db = buildStubDb({ client_integrity_flags: [{ flag_id: 1, account_id: 9001, billing_entity_id: 4, customer_id: 7, code: 'unbilled_wrong_business_job' }] },
         (sql, bindings) => {
            if (!/SELECT DISTINCT e AS billing_entity_id/.test(sql)) return undefined;
            for (const table of ['customer_transactions', 'customer_invoices', 'customer_payments', 'customer_writeoffs', 'payment_receipts',
               'client_credit_lots', 'ar_obligations', 'credit_memos', 'billing_cutover_allocations', 'customer_retainers_and_prepayments']) expect(sql, table).to.include(`public.${table}`);
            expect(sql).to.include("ds2_effective_entity(account_id,'customer_payments',payment_id,billing_entity_id)");
            // A legacy retainer's business is its EFFECTIVE business, not the stored column.
            expect(sql).to.include("ds2_effective_entity(account_id,'customer_retainers_and_prepayments',retainer_id,billing_entity_id)");
            expect((sql.match(/\?/g) || []).length).to.equal(bindings.length); // every table is asked about this account and client
            return Promise.resolve({ rows: [{ billing_entity_id: 2 }, { billing_entity_id: 1 }] }); // incl. a held-receipt-only business
         });
      expect(await checks.entitiesFor(db, 9001, 7, [3, 2])).to.deep.equal([1, 2, 3, 4]);
   });

   it('finds a business whose only activity is a split opening balance or a transferred credit', async () => {
      // The destination holds nothing but an opening slice (allocation) / a transfer's retainer row: the discovery query
      // returns it, and a transfer also NAMES both businesses to the queue, so the check visits it either way.
      const db = buildStubDb({ client_integrity_flags: [] }, sql => (/SELECT DISTINCT e AS billing_entity_id/.test(sql) ? { rows: [{ billing_entity_id: 5 }] } : undefined));
      expect(await checks.entitiesFor(db, 9001, 7, [])).to.deep.equal([5]);
      expect(await checks.entitiesFor(db, 9001, 7, [2, 5])).to.deep.equal([2, 5]);
   });
});

describe('domino guard: a cross-business write names every business it touched', () => {
   const tracker = require('../../../src/utils/integrityTracker');
   const hook = require('../../../src/utils/integrityHook');
   const { storage } = require('../../../src/utils/auditContext');
   const original = checks.queueClientCheck;
   let queued;
   beforeEach(() => { queued = []; checks.queueClientCheck = (a, c, d, entityIds) => { queued.push([a, c, d, entityIds]); return true; }; });
   afterEach(() => { checks.queueClientCheck = original; });
   const send = (connection, sql) => tracker.observe(connection, tracker.classify(sql));

   it('queues the source and the destination of a credit transfer (an unscoped write) after the commit', () => {
      const connection = {};
      send(connection, 'BEGIN;');
      hook.noteFinancialWrite({ client: { connection }, isTransaction: true }, 9001, 7, [2, 3]);
      expect(queued).to.deep.equal([]);
      send(connection, 'COMMIT;');
      expect(queued).to.deep.equal([[9001, 7, null, [2, 3]]]);
   });

   it('adds the named businesses to the one the request is scoped to', async () => {
      const connection = {};
      send(connection, 'BEGIN;');
      await storage.run({ billingEntityId: 1 }, async () => hook.noteFinancialWrite({ client: { connection }, isTransaction: true }, 9001, 7, [3, 3, 'x', 0]));
      send(connection, 'COMMIT;');
      expect(queued).to.deep.equal([[9001, 7, null, [1, 3]]]);
   });
});

describe('domino guard: lock order of a flag write', () => {
   const { asSystem, storage } = require('../../../src/utils/auditContext');
   const SCOPE = { accountId: 9001, entityId: 1, customerId: 7 };

   it('takes the account audit lock BEFORE the customer row lock, for a system job with no request user', async () => {
      const seen = [];
      const db = buildStubDb({ client_integrity_flags: [], customers: [{ customer_id: 7, account_id: 9001 }] }, (sql, bindings) => {
         if (/pg_advisory_xact_lock\(260026/.test(sql)) seen.push({ tablesQueriedBefore: db._calls.queries.length, bindings });
         return undefined;
      });
      await asSystem('integrity/check', () => flags.applyResults(db, { ...SCOPE, failures: [{ code: 'three_view_drift', detail: {} }], checked: checks.CHECKED }), { accountId: 9001 });
      expect(seen).to.have.length(1);
      expect(seen[0].bindings).to.deep.equal([9001]);
      expect(seen[0].tablesQueriedBefore, 'no table query (so no customer lock) came first').to.equal(0);
      expect(db._calls.queries.findIndex(q => q.table === 'customers' && q.forUpdate)).to.be.greaterThan(-1);
   });

   it('takes it for an acknowledgement too', async () => {
      const seen = [];
      const db = buildStubDb({ client_integrity_flags: [{ flag_id: 3, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'three_view_drift' }] },
         (sql, bindings) => { if (/pg_advisory_xact_lock\(260026/.test(sql)) seen.push({ before: db._calls.queries.length, bindings }); return undefined; });
      await flags.acknowledge(db, { accountId: 9001, flagId: 3, userId: 4, reason: 'Reviewed with accountant' });
      expect(seen).to.deep.equal([{ before: 0, bindings: [9001] }]);
   });

   it('asSystem names the account for a job that has no request, and still prefers the request user when there is one', () => {
      expect(asSystem('job', () => storage.getStore().accountId, { accountId: 9001 })).to.equal(9001);
      expect(asSystem('job', () => storage.getStore().accountId)).to.equal(undefined);
      expect(storage.run({ request: { user: { account_id: 5 } } }, () => asSystem('job', () => storage.getStore().accountId))).to.equal(5);
      expect(storage.run({ accountId: 6 }, () => asSystem('job', () => storage.getStore().accountId))).to.equal(6);
   });
});

describe('domino guard: one client across businesses keeps what already committed', () => {
   const originals = { getCustomer: auditSvc.getCustomer, readScope: explainService.readScope, computeEngine: explainService.computeEngine,
      arOutstanding: explainService.arOutstanding, loadLines: queries.loadLines, loadStatements: queries.loadStatements, loadActivation: queries.loadActivation };
   const rows = { invoices: [], payments: [], writeoffs: [], transactions: [], retainers: [], retainerEvents: [], corrections: [] };
   const wrong = { transaction_id: 1, customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 100, customer_job_id: 50,
      job_entity_id: 9, category_entity_id: null, rule_reasons: [], tracker_reasons: [], source_timesheet_entry_id: null, tracker_link_entry_ids: null, after_branch: true };
   const seenOptions = [];
   let db;
   beforeEach(() => {
      seenOptions.length = 0;
      db = buildStubDb({ customers: [{ customer_id: 7, account_id: 9001, is_customer_active: true }], client_integrity_flags: [] },
         sql => (/SELECT DISTINCT e AS billing_entity_id/.test(sql) ? { rows: [{ billing_entity_id: 1 }, { billing_entity_id: 2 }] } : undefined));
      auditSvc.getCustomer = async () => ({ customer_id: 7 });
      explainService.readScope = async () => rows;
      explainService.computeEngine = async () => ({ invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 });
      explainService.arOutstanding = async () => 0;
      queries.loadActivation = async () => ({ tracker_source_lost: '2026-11-01 00:00:00.000000', statement_lines_mismatch: '2026-11-02 00:00:00.000000' });
      queries.loadStatements = async (trx, account, ids, options) => { seenOptions.push(['statements', options]); return []; };
      // Business 1 reads fine and fails the invariant; business 2 cannot be read at all.
      queries.loadLines = async (trx, account, ids, options) => { seenOptions.push(['lines', options]); if (options.entityId === 2) throw new Error('read failed'); return [wrong]; };
   });
   afterEach(() => {
      auditSvc.getCustomer = originals.getCustomer;
      Object.assign(explainService, { readScope: originals.readScope, computeEngine: originals.computeEngine, arOutstanding: originals.arOutstanding });
      Object.assign(queries, { loadLines: originals.loadLines, loadStatements: originals.loadStatements, loadActivation: originals.loadActivation });
   });

   it('returns the committed flag together with the failing business, and never throws it into the caller', async () => {
      const result = await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(result.created.map(f => [f.billing_entity_id, f.code])).to.deep.equal([[1, 'unbilled_wrong_business_job']]);
      expect(result.errors).to.deep.equal([{ entityId: 2, message: 'read failed' }]);
      expect(result.businesses).to.equal(1);
      expect(db._store.client_integrity_flags).to.have.length(1); // really committed
   });

   it('passes the recorded activation boundaries to the two loaders, and the whole ledger to the lines', async () => {
      await quiet(() => checks.runClientCheck(db, 9001, 7));
      const [lines] = seenOptions.filter(([kind]) => kind === 'lines').map(([, o]) => o);
      const [statements] = seenOptions.filter(([kind]) => kind === 'statements').map(([, o]) => o);
      expect(lines).to.include({ period: 'any', trackerSince: '2026-11-01 00:00:00.000000' });
      expect(statements).to.include({ since: '2026-11-02 00:00:00.000000' });
      // An account with no recorded boundary has none: every row counts.
      queries.loadActivation = async () => ({});
      seenOptions.length = 0;
      await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(seenOptions.find(([kind]) => kind === 'lines')[1]).to.include({ trackerSince: null, installed: true });
      expect(seenOptions.find(([kind]) => kind === 'statements')[1]).to.include({ since: null, installed: true });
      // A database without the activation table (loadActivation null) is NOT "no boundary": the loaders mark every row as history.
      queries.loadActivation = async () => null;
      seenOptions.length = 0;
      await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(seenOptions.find(([kind]) => kind === 'lines')[1]).to.include({ trackerSince: null, installed: false });
      expect(seenOptions.find(([kind]) => kind === 'statements')[1]).to.include({ since: null, installed: false });
   });

   it('the nightly sweep counts the committed flag in its notification although another business of that client failed', async () => {
      const sent = [];
      const result = await quiet(() => checks.runNightly(db, { accounts: [9001], env: { RUN_SCHEDULED_AUTOMATIONS: 'true' }, loadInternal: async () => new Set(),
         check: (handle, accountId, customerId) => checks.runClientCheck(handle, accountId, customerId),
         notify: async (handle, accountId, created) => { sent.push(created.map(f => [f.customer_id, f.billing_entity_id, f.code])); } }));
      expect(sent).to.deep.equal([[[7, 1, 'unbilled_wrong_business_job']]]);
      expect(result).to.deep.equal([{ accountId: 9001, checked: 0, failed: 1, newFlags: 1 }]);
      // The next sweep finds that flag already open, so it would never be "new" again: it had to be reported now.
      const again = await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(again.created).to.deep.equal([]);
   });
});

describe('domino guard: a result older than the newest financial commit is discarded, never written', () => {
   const SCOPE = { accountId: 9001, entityId: 1, customerId: 7 };
   const originals = { getCustomer: auditSvc.getCustomer, readScope: explainService.readScope, computeEngine: explainService.computeEngine,
      arOutstanding: explainService.arOutstanding, loadLines: queries.loadLines, loadStatements: queries.loadStatements, loadActivation: queries.loadActivation,
      queueClientCheck: checks.queueClientCheck };
   const rows = { invoices: [], payments: [], writeoffs: [], transactions: [], retainers: [], retainerEvents: [], corrections: [] };
   const wrong = { transaction_id: 1, customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 100, customer_job_id: 50,
      job_entity_id: 9, category_entity_id: null, rule_reasons: [], tracker_reasons: [], source_timesheet_entry_id: null, tracker_link_entry_ids: null, after_branch: true };
   let db, ledger, versionReads, requeued;
   // The account's audit events, as { event_id, customer_id, entity }. A job category carries no customer id.
   const event = (event_id, customer_id, entity) => ({ event_id, customer_id, entity });
   beforeEach(() => {
      // ledger.events: the account's audit chain; ledger.bad: the newest commit put a line on another business's job.
      ledger = { events: [event(5, 7, 'customer_transactions')], bad: false, commitDuringEvaluation: null, bumpEveryRead: false };
      versionReads = []; requeued = [];
      let accountLocked = false;
      db = buildStubDb({ customers: [{ customer_id: 7, account_id: 9001 }],
         client_integrity_flags: [{ flag_id: 1, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'unbilled_wrong_business_job', detail: '{}' }] },
      (sql, bindings) => {
         if (/SELECT DISTINCT e AS billing_entity_id/.test(sql)) return { rows: [{ billing_entity_id: 1 }] };
         if (/pg_advisory_xact_lock\(260026/.test(sql)) { accountLocked = true; return undefined; }
         if (/max\(event_id\)/.test(sql)) {
            expect(sql).to.include("entity NOT IN ('client_integrity_flags','audit_actions')");
            expect(bindings[0]).to.equal(9001);
            // Evaluated over the stub chain for what the query names: a query narrowed to the client only sees its own events.
            const perClient = /customer_id=\?/.test(sql);
            const seen = ledger.events.filter(e => !['client_integrity_flags', 'audit_actions'].includes(e.entity) && (!perClient || e.customer_id === 7));
            const version = Math.max(0, ...seen.map(e => e.event_id));
            versionReads.push({ version, accountLocked, customerLocked: db._calls.queries.some(q => q.table === 'customers' && q.forUpdate) });
            if (ledger.bumpEveryRead) ledger.events.push(event(version + 1, 7, 'customer_transactions'));
            accountLocked = false;
            return Promise.resolve({ rows: [{ version: String(version) }] });
         }
         return undefined;
      });
      auditSvc.getCustomer = async () => ({ customer_id: 7 });
      explainService.readScope = async () => rows;
      explainService.computeEngine = async () => ({ invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 });
      // The last read of an evaluation: a write commits right after it, before the result is written.
      explainService.arOutstanding = async () => {
         if (ledger.commitDuringEvaluation) { ledger.events.push(ledger.commitDuringEvaluation); ledger.commitDuringEvaluation = null; ledger.bad = true; }
         return 0;
      };
      queries.loadActivation = async () => ({});
      queries.loadStatements = async () => [];
      queries.loadLines = async () => (ledger.bad ? [wrong] : []);
      checks.queueClientCheck = (a, c, d, entityIds) => { requeued.push([a, c, entityIds]); return true; };
   });
   afterEach(() => {
      auditSvc.getCustomer = originals.getCustomer;
      Object.assign(explainService, { readScope: originals.readScope, computeEngine: originals.computeEngine, arOutstanding: originals.arOutstanding });
      Object.assign(queries, { loadLines: originals.loadLines, loadStatements: originals.loadStatements, loadActivation: originals.loadActivation });
      checks.queueClientCheck = originals.queueClientCheck;
   });
   const openFlags = () => db._store.client_integrity_flags.filter(f => !f.resolved_at).map(f => f.code);

   it('an older clean result cannot clear the open flag after a newer bad commit: it is discarded and the client re-evaluated', async () => {
      // The evaluation reads the clean books at version 5; the bad commit lands as version 6.
      ledger.bad = false; ledger.commitDuringEvaluation = event(6, 7, 'customer_transactions');
      const result = await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(openFlags()).to.deep.equal(['unbilled_wrong_business_job']); // still blocking billing
      expect(result.cleared).to.deep.equal([]);
      expect(result.created).to.deep.equal([]);
      expect(result.stale).to.deep.equal([]);
      // evaluation (5) -> under the lock (6: stale, nothing written) -> re-evaluation (6) -> under the lock (6: written)
      expect(versionReads.map(r => r.version)).to.deep.equal([5, 6, 6, 6]);
      expect(versionReads.filter((r, i) => i % 2 === 1).every(r => r.accountLocked && r.customerLocked)).to.equal(true); // compared under both locks
      expect(requeued).to.deep.equal([]);
   });

   it('a job category moved to another business between evaluation and persistence (an audit event with no client id) keeps the flag open', async () => {
      // Moving the category makes the client's line a wrong-business line, though the category row names no client.
      ledger.bad = false; ledger.commitDuringEvaluation = event(6, null, 'customer_job_categories');
      const result = await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(openFlags()).to.deep.equal(['unbilled_wrong_business_job']);
      expect(result.cleared).to.deep.equal([]);
      expect(versionReads.map(r => r.version)).to.deep.equal([5, 6, 6, 6]); // the older clean result was discarded
      // An action that writes no row (opening a PDF) and the flags' own rows do not make a result stale.
      versionReads.length = 0;
      ledger.events.push(event(7, 7, 'audit_actions'), event(8, 7, 'client_integrity_flags'));
      await flags.applyResults(db, { ...SCOPE, failures: [{ code: 'unbilled_wrong_business_job', detail: {} }], checked: checks.CHECKED, version: '6' })
         .then(r => expect(r.stale).to.equal(false));
   });

   it('applyResults compares the version under the flag-write lock: a stale result writes nothing, a current one is applied', async () => {
      ledger.events.push(event(6, 7, 'customer_transactions'));
      const stale = await flags.applyResults(db, { ...SCOPE, failures: [], checked: checks.CHECKED, version: '5' });
      expect(stale).to.deep.equal({ created: [], cleared: [], stale: true });
      expect(openFlags()).to.deep.equal(['unbilled_wrong_business_job']);
      const staleBad = await flags.applyResults(db, { ...SCOPE, failures: [{ code: 'three_view_drift', detail: {} }], checked: checks.CHECKED, version: '5' });
      expect(staleBad.created).to.deep.equal([]); // nor can a stale bad result open a flag
      const current = await flags.applyResults(db, { ...SCOPE, failures: [], checked: checks.CHECKED, version: '6' });
      expect(current).to.include({ stale: false });
      expect(current.cleared).to.deep.equal([1]);
      expect(openFlags()).to.deep.equal([]);
   });

   it('a client whose books keep changing is retried a few times, then left to a fresh debounced check', async () => {
      ledger.bumpEveryRead = true;
      const result = await quiet(() => checks.runClientCheck(db, 9001, 7));
      expect(result.stale).to.deep.equal([1]);
      expect(result.businesses).to.equal(0);
      expect(openFlags()).to.deep.equal(['unbilled_wrong_business_job']);
      expect(requeued).to.deep.equal([[9001, 7, [1]]]);
      expect(versionReads).to.have.length(6); // three evaluations, three discarded writes
   });
});

describe('domino guard: nightly check', () => {
   const customers = [7, 8, 9].map(customer_id => ({ customer_id, account_id: 9001, is_customer_active: true }));
   const on = { RUN_SCHEDULED_AUTOMATIONS: 'true' };

   it('does nothing unless RUN_SCHEDULED_AUTOMATIONS is exactly "true"', async () => {
      let called = 0;
      const check = async () => { called++; return { created: [] }; };
      for (const env of [{ RUN_SCHEDULED_AUTOMATIONS: 'false' }, {}, { NODE_ENV: 'production' }, { NODE_ENV: 'production', RUN_SCHEDULED_AUTOMATIONS: '' },
         { NODE_ENV: 'production', RUN_SCHEDULED_AUTOMATIONS: 'TRUE' }, { RUN_SCHEDULED_AUTOMATIONS: '1' }]) {
         expect(await checks.runNightly(buildStubDb({ customers }), { accounts: [9001], check, env }), JSON.stringify(env)).to.deep.equal([]);
      }
      expect(called).to.equal(0);
      expect(checks.nightlyEnabled({ NODE_ENV: 'production', RUN_SCHEDULED_AUTOMATIONS: 'true' })).to.equal(true);
   });

   it('checks each active non-internal client, survives a failing client and sends one summary notification', async () => {
      const seen = [], sent = [];
      const result = await quiet(() => checks.runNightly(buildStubDb({ customers }), {
         accounts: [9001], env: on, loadInternal: async () => new Set([8]),
         check: async (db, accountId, customerId) => {
            seen.push(customerId);
            if (customerId === 9) throw new Error('boom');
            return { created: [{ flag_id: 1, customer_id: customerId, code: 'three_view_drift' }] };
         },
         notify: async (db, accountId, created) => { sent.push({ accountId, created }); }
      }));
      expect(seen).to.deep.equal([7, 9]);
      expect(result).to.deep.equal([{ accountId: 9001, checked: 1, failed: 1, newFlags: 1 }]);
      expect(sent).to.have.length(1);
      expect(sent[0].created.map(f => f.customer_id)).to.deep.equal([7]);
   });

   it('also checks an inactive client with a balance, and one with an open flag, but not an idle inactive client', async () => {
      const tables = {
         customers: [{ customer_id: 7, account_id: 9001, is_customer_active: true }, { customer_id: 10, account_id: 9001, is_customer_active: false },
            { customer_id: 11, account_id: 9001, is_customer_active: false }, { customer_id: 12, account_id: 9001, is_customer_active: false }],
         // Client 10 is inactive but still owes $250 on its last statement.
         // Client 12's settled statement predates the activation boundary: idle history.
         customer_invoices: [{ customer_invoice_id: 1, account_id: 9001, customer_id: 10, remaining_balance_on_invoice: '250.00' },
            { customer_invoice_id: 2, account_id: 9001, customer_id: 12, remaining_balance_on_invoice: '0.00', created_at: '2026-10-01 10:00:00' }],
         customer_transactions: [],
         client_integrity_flags: [{ flag_id: 1, account_id: 9001, billing_entity_id: 1, customer_id: 11, code: 'three_view_drift' }]
      };
      const since = '2026-11-01 00:00:00';
      let db;
      db = buildStubDb(tables, (sql, bindings) => {
         if (/FROM public\.client_integrity_activation/.test(sql)) return Promise.resolve({ rows: [{ code: 'statement_lines_mismatch', activated_at: since },
            { code: 'tracker_source_lost', activated_at: since }] });
         if (!/is_customer_active IS NOT TRUE/.test(sql)) return undefined;
         // The activity query, evaluated over the stub store for the conditions it names.
         for (const condition of ['t.customer_invoice_id IS NULL AND t.is_transaction_billable', 'COALESCE(i.remaining_balance_on_invoice,0) <> 0',
            'public.payment_receipts', 'public.client_credit_lots']) expect(sql, condition).to.include(condition);
         // [account, statement boundary, tracker boundary].
         expect(bindings).to.deep.equal([9001, since, since]);
         const s = db._store;
         const active = c => s.customer_transactions.some(t => t.customer_id === c.customer_id && t.customer_invoice_id == null && t.is_transaction_billable) ||
            s.customer_invoices.some(i => i.customer_id === c.customer_id && Number(i.remaining_balance_on_invoice) !== 0);
         return Promise.resolve({ rows: s.customers.filter(c => c.account_id === 9001 && c.is_customer_active !== true && active(c)).map(c => ({ customer_id: c.customer_id })) });
      });
      const seen = [];
      const result = await checks.runNightly(db, { accounts: [9001], env: on, loadInternal: async () => new Set(),
         check: async (handle, accountId, customerId) => { seen.push(customerId); return { created: [] }; }, notify: async () => {} });
      expect(seen).to.deep.equal([7, 10, 11]);
      expect(result).to.deep.equal([{ accountId: 9001, checked: 3, failed: 0, newFlags: 0 }]);
   });

   it('also checks an inactive client whose only balance is an unapplied legacy payment, or a pending job write-off', async () => {
      const inactive = id => ({ customer_id: id, account_id: 9001, is_customer_active: false });
      const tables = {
         customers: [13, 14, 15, 16].map(inactive),
         // 13: a $75 payment applied to no statement. 16: a payment already on a statement.
         customer_payments: [{ payment_id: 1, account_id: 9001, customer_id: 13, customer_invoice_id: null, payment_amount: '-75.00' },
            { payment_id: 2, account_id: 9001, customer_id: 16, customer_invoice_id: 9, payment_amount: '-20.00' }],
         // 14: a job write-off entered after its last statement (pending). 15: one its last statement already netted.
         customer_writeoffs: [{ writeoff_id: 1, account_id: 9001, customer_id: 14, billing_entity_id: 1, customer_invoice_id: null, created_at: '2026-11-20 10:00:00' },
            { writeoff_id: 2, account_id: 9001, customer_id: 15, billing_entity_id: 1, customer_invoice_id: null, created_at: '2026-10-20 10:00:00' }],
         customer_invoices: [{ customer_invoice_id: 3, parent_invoice_id: null, account_id: 9001, customer_id: 14, billing_entity_id: 1, remaining_balance_on_invoice: '0.00', created_at: '2026-11-01 10:00:00' },
            { customer_invoice_id: 4, parent_invoice_id: null, account_id: 9001, customer_id: 15, billing_entity_id: 1, remaining_balance_on_invoice: '0.00', created_at: '2026-11-01 10:00:00' },
            { customer_invoice_id: 9, parent_invoice_id: null, account_id: 9001, customer_id: 16, billing_entity_id: 1, remaining_balance_on_invoice: '0.00', created_at: '2026-11-01 10:00:00' }],
         customer_transactions: [], client_integrity_flags: []
      };
      let db;
      db = buildStubDb(tables, sql => {
         if (!/is_customer_active IS NOT TRUE/.test(sql)) return undefined;
         for (const condition of ['FROM public.customer_payments p', 'p.customer_invoice_id IS NULL AND COALESCE(p.payment_amount,0) <> 0',
            'FROM public.customer_writeoffs w', 'w.customer_invoice_id IS NULL AND NOT EXISTS', 's.created_at >= w.created_at',
            's.billing_entity_id IS NOT DISTINCT FROM w.billing_entity_id']) expect(sql, condition).to.include(condition);
         // The two new sources, evaluated over the stub store as the query states them.
         const s = db._store;
         const unapplied = c => s.customer_payments.some(p => p.customer_id === c.customer_id && p.customer_invoice_id == null && Number(p.payment_amount) !== 0);
         const pending = c => s.customer_writeoffs.some(w => w.customer_id === c.customer_id && w.customer_invoice_id == null &&
            !s.customer_invoices.some(i => i.customer_id === w.customer_id && i.billing_entity_id === w.billing_entity_id && i.parent_invoice_id == null && i.created_at >= w.created_at));
         return Promise.resolve({ rows: s.customers.filter(c => c.is_customer_active !== true && (unapplied(c) || pending(c))).map(c => ({ customer_id: c.customer_id })) });
      });
      const seen = [];
      await checks.runNightly(db, { accounts: [9001], env: on, loadInternal: async () => new Set(),
         check: async (handle, accountId, customerId) => { seen.push(customerId); return { created: [] }; }, notify: async () => {} });
      expect(seen).to.deep.equal([13, 14]);
   });

   it('also checks an inactive client whose only activity is a settled post-activation statement and its billed work, and flags its missing issue record', async () => {
      const inactive = id => ({ customer_id: id, account_id: 9001, is_customer_active: false });
      const since = '2026-11-01 00:00:00';
      const tables = {
         customers: [20, 21].map(inactive),
         // 20: a statement issued after the boundary, paid in full, with no frozen issue record, and no flag yet. 21: the same before the boundary.
         customer_invoices: [{ customer_invoice_id: 7, parent_invoice_id: null, account_id: 9001, customer_id: 20, billing_entity_id: 1, invoice_number: 'INV-7',
               invoice_date: '2026-11-10', total_charges: '120.00', remaining_balance_on_invoice: '0.00', created_at: '2026-11-10 10:00:00' },
            { customer_invoice_id: 8, parent_invoice_id: null, account_id: 9001, customer_id: 21, billing_entity_id: 1, invoice_number: 'INV-8',
               invoice_date: '2026-10-10', total_charges: '90.00', remaining_balance_on_invoice: '0.00', created_at: '2026-10-10 10:00:00' }],
         customer_transactions: [
            { transaction_id: 70, account_id: 9001, customer_id: 20, customer_invoice_id: 7, is_transaction_billable: true, total_transaction: '120.00', created_at: '2026-11-09 10:00:00' },
            { transaction_id: 80, account_id: 9001, customer_id: 21, customer_invoice_id: 8, is_transaction_billable: true, total_transaction: '90.00', created_at: '2026-10-09 10:00:00' }],
         customer_payments: [], customer_writeoffs: [], client_integrity_flags: []
      };
      let installed = true, activityBindings = null, db;
      db = buildStubDb(tables, (sql, bindings) => {
         if (/FROM public\.client_integrity_activation/.test(sql)) {
            if (!installed) { const e = new Error('relation "client_integrity_activation" does not exist'); e.code = '42P01'; return Promise.reject(e); }
            return Promise.resolve({ rows: [{ code: 'statement_lines_mismatch', activated_at: since }, { code: 'tracker_source_lost', activated_at: since }] });
         }
         if (!/is_customer_active IS NOT TRUE/.test(sql)) return undefined;
         activityBindings = bindings;
         // The conditions the query states, with the boundaries it binds ([account, statement boundary, tracker boundary]).
         const st = db._store;
         const after = (at, boundary) => boundary == null || at == null || at >= boundary;
         const statements = sql.includes('i.created_at >= b.since'), work = sql.includes('t.created_at >= b.since');
         const judged = c => (statements && st.customer_invoices.some(i => i.customer_id === c.customer_id && after(i.created_at, bindings[1]))) ||
            (work && st.customer_transactions.some(t => t.customer_id === c.customer_id && t.customer_invoice_id != null && after(t.created_at, bindings[2])));
         const owes = c => st.customer_invoices.some(i => i.customer_id === c.customer_id && Number(i.remaining_balance_on_invoice) !== 0) ||
            st.customer_transactions.some(t => t.customer_id === c.customer_id && t.customer_invoice_id == null && t.is_transaction_billable);
         return Promise.resolve({ rows: st.customers.filter(c => c.is_customer_active !== true && (owes(c) || judged(c))).map(c => ({ customer_id: c.customer_id })) });
      });
      const seen = [], results = [];
      const check = async (handle, accountId, customerId) => {
         seen.push(customerId);
         // The statement rows as loadStatements returns them: no frozen issue, after_activation from the boundary.
         const statements = tables.customer_invoices.filter(i => i.customer_id === customerId).map(i => ({ customer_invoice_id: i.customer_invoice_id, parent_invoice_id: null,
            customer_id: customerId, entity_id: 1, invoice_number: i.invoice_number, invoice_date: i.invoice_date, created_at_exact: i.created_at, total_charges: i.total_charges,
            total_write_offs: 0, has_issue: false, stamped_line_count: 1, stamped_lines_total: i.total_charges, stamped_fractional_count: 0, after_activation: i.created_at >= since }));
         const result = checks.evaluate({ engine: null, audit: null, ar: null, lines: [], statements });
         results.push({ customerId, failures: result.failures });
         return { created: result.failures.map((f, n) => ({ flag_id: n + 1, customer_id: customerId, code: f.code })) };
      };
      await checks.runNightly(db, { accounts: [9001], env: on, loadInternal: async () => new Set(), notify: async () => {}, check });
      expect(activityBindings).to.deep.equal([9001, since, since]);
      expect(seen).to.deep.equal([20]);
      expect(results[0].failures).to.deep.equal([{ code: 'statement_lines_mismatch',
         detail: { statements: [{ invoiceId: 7, number: 'INV-7', gap: 0, reason: 'missing_issue' }], count: 1 } }]);

      // Without migration 054 every row is history: no statement or billed work is judged, so neither client is swept in.
      installed = false; seen.length = 0;
      await checks.runNightly(db, { accounts: [9001], env: on, loadInternal: async () => new Set(), notify: async () => {}, check });
      expect(activityBindings).to.deep.equal([9001]);
      expect(seen).to.deep.equal([]);
   });

   it('also checks an inactive client whose only balance is an open AR obligation, and detects the three-view drift', async () => {
      const inactive = id => ({ customer_id: id, account_id: 9001, is_customer_active: false });
      const tables = {
         customers: [17, 18].map(inactive),
         // 17: AR still carries $250 open, while its statement row shows nothing remaining. 18: an obligation fully applied.
         ar_obligations: [{ obligation_id: 1, account_id: 9001, customer_id: 17, billing_entity_id: 1, amount: '250.00' },
            { obligation_id: 2, account_id: 9001, customer_id: 18, billing_entity_id: 1, amount: '80.00' }],
         ar_applications: [{ application_id: 1, account_id: 9001, customer_id: 18, billing_entity_id: 1, obligation_id: 2, amount: '80.00', direction: 1 }],
         customer_invoices: [{ customer_invoice_id: 5, parent_invoice_id: null, account_id: 9001, customer_id: 17, billing_entity_id: 1, remaining_balance_on_invoice: '0.00' },
            { customer_invoice_id: 6, parent_invoice_id: null, account_id: 9001, customer_id: 18, billing_entity_id: 1, remaining_balance_on_invoice: '0.00' }],
         customer_transactions: [], customer_payments: [], customer_writeoffs: [], client_integrity_flags: []
      };
      const s = tables;
      const openObligation = o => Number(o.amount) > s.ar_applications.filter(a => a.obligation_id === o.obligation_id && a.customer_id === o.customer_id)
         .reduce((n, a) => n + a.direction * Number(a.amount), 0);
      let db;
      db = buildStubDb(tables, sql => {
         if (!/is_customer_active IS NOT TRUE/.test(sql)) return undefined;
         for (const condition of ['FROM public.ar_obligations o', 'o.amount > COALESCE((SELECT sum(a.direction*a.amount) FROM public.ar_applications a',
            'a.obligation_id=o.obligation_id']) expect(sql, condition).to.include(condition);
         const st = db._store;
         const owes = c => st.ar_obligations.some(o => o.customer_id === c.customer_id && openObligation(o)) ||
            st.customer_invoices.some(i => i.customer_id === c.customer_id && Number(i.remaining_balance_on_invoice) !== 0);
         return Promise.resolve({ rows: st.customers.filter(c => c.is_customer_active !== true && owes(c)).map(c => ({ customer_id: c.customer_id })) });
      });
      const seen = [], results = [];
      await checks.runNightly(db, { accounts: [9001], env: on, loadInternal: async () => new Set(), notify: async () => {},
         check: async (handle, accountId, customerId) => {
            seen.push(customerId);
            // The three views for this client: the engine and the audit read the statement rows ($0), AR reads the obligations.
            const rowsOwed = s.customer_invoices.filter(i => i.customer_id === customerId).reduce((n, i) => n + Number(i.remaining_balance_on_invoice), 0);
            const ar = s.ar_obligations.filter(o => o.customer_id === customerId && openObligation(o)).reduce((n, o) => n + Number(o.amount), 0);
            const result = checks.evaluate({ engine: { invoiceTotal: rowsOwed, preCreditTotal: rowsOwed, outstanding: rowsOwed },
               audit: { totals: { audit_balance: rowsOwed, outstanding_invoices: rowsOwed } }, ar, lines: [], statements: [] });
            results.push({ customerId, codes: result.failures.map(f => f.code), detail: result.failures[0] && result.failures[0].detail });
            return { created: result.failures.map((f, i) => ({ flag_id: i + 1, customer_id: customerId, code: f.code })) };
         } });
      expect(seen).to.deep.equal([17]);
      expect(results).to.have.length(1);
      expect(results[0].codes).to.deep.equal(['three_view_drift']);
      expect(results[0].detail.diffs.ar_vs_engine).to.equal(250);
   });

   it('sends no notification when nothing new was flagged', async () => {
      let notified = 0;
      await checks.runNightly(buildStubDb({ customers }), { accounts: [9001], env: on, loadInternal: async () => new Set(), check: async () => ({ created: [] }), notify: async () => { notified++; } });
      expect(notified).to.equal(0);
   });

   it('runs every sweep check through the account\'s queue, so it never overlaps an after-write check for that account', async () => {
      let running = 0, peak = 0;
      const order = [];
      const queue = createIntegrityQueue({
         run: async job => { running++; peak = Math.max(peak, running); order.push(job.customerId); await tick(); await tick(); running--; return { created: [] }; },
         setTimer: fn => ({ fn }), clearTimer: () => {}
      });
      const sweep = checks.runNightly(buildStubDb({ customers }), { accounts: [9001], env: on, queue, loadInternal: async () => new Set(), notify: async () => {} });
      await tick(); await tick(); await tick();
      const afterWrite = queue.runNow({ accountId: 9001, customerId: 99 }); // a save's check arrives mid-sweep
      await Promise.all([sweep, afterWrite]);
      expect(peak).to.equal(1);
      expect(queue.stats.maxConcurrentPerAccount).to.equal(1);
      expect(order).to.include.members([7, 8, 9, 99]);
      expect(order).to.have.length(4);
   });

   it('summarizes new flags for the admins in one notification', async () => {
      const notifications = require('../../../src/endpoints/notifications/notifications-service');
      const originalInsert = notifications.insertForUsers;
      const calls = [];
      notifications.insertForUsers = async (db, args) => { calls.push(args); return []; };
      const db = () => ({ where: () => ({ whereRaw: () => ({ select: async () => [{ user_id: 1 }, { user_id: 2 }] }) }) });
      try {
         await checks.notifyAdmins(db, 9001, [{ flag_id: 1, customer_id: 7, code: 'three_view_drift' }, { flag_id: 2, customer_id: 8, code: 'three_view_drift' }, { flag_id: 3, customer_id: 8, code: 'tracker_source_lost' }]);
      } finally { notifications.insertForUsers = originalInsert; }
      expect(calls).to.have.length(1);
      expect(calls[0]).to.include({ accountId: 9001, type: 'integrity_flags_detected' });
      expect(calls[0].userIds).to.deep.equal([1, 2]);
      expect(calls[0].payload.byCode).to.deep.equal({ three_view_drift: 2, tracker_source_lost: 1 });
      expect(calls[0].payload.flags).to.have.length(3);
   });
});

describe('migration 054 text', () => {
   const sql = fs.readFileSync(path.join(__dirname, '../../../migrations/054.client_integrity_flags.sql'), 'utf8');
   it('is plain SQL under the migration file contract', () => {
      expect(() => require('../../../scripts/plain-sql')(sql, '054.client_integrity_flags.sql')).to.not.throw();
   });
   it('is idempotent: every create is guarded and every trigger is dropped first', () => {
      expect(sql).to.match(/CREATE TABLE IF NOT EXISTS client_integrity_flags/);
      for (const m of sql.match(/CREATE (UNIQUE )?INDEX [^\n]*/g)) expect(m).to.match(/IF NOT EXISTS/);
      expect(sql.match(/CREATE TRIGGER/g)).to.have.length(sql.match(/DROP TRIGGER IF EXISTS/g).length);
      expect(sql).to.match(/CREATE OR REPLACE FUNCTION ds2_client_integrity_flag_guard/);
      expect(sql).to.not.match(/\bDROP TABLE\b|\bTRUNCATE TABLE\b|\bDELETE FROM\b/i);
   });
   it('has the specified columns and one open flag per account, business, client and code', () => {
      for (const column of ['flag_id', 'account_id', 'billing_entity_id', 'customer_id', 'code', 'detail jsonb', 'detected_at', 'resolved_at', 'resolved_by_user_id', 'resolution_reason']) {
         expect(sql, column).to.include(column);
      }
      expect(sql).to.match(/CREATE UNIQUE INDEX IF NOT EXISTS client_integrity_flags_open\s+ON client_integrity_flags\(account_id,billing_entity_id,customer_id,code\)\s+WHERE resolved_at IS NULL/);
      expect(sql).to.match(/FOREIGN KEY \(account_id,billing_entity_id\) REFERENCES billing_entities\(account_id,billing_entity_id\)/);
   });
   it('is audited like 052/053 and keeps the flag within one account', () => {
      expect(sql).to.include("set_config('app.audit_source','migration/054.client_integrity_flags',true)");
      expect(sql).to.include("ds2_capture_audit('flag_id')");
      expect(sql).to.match(/ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_flags/);
      expect(sql).to.match(/customer_id=NEW\.customer_id AND account_id=NEW\.account_id/);
      expect(sql).to.match(/user_id=NEW\.resolved_by_user_id AND account_id=NEW\.account_id/);
      expect(sql).to.match(/RAISE EXCEPTION 'Integrity flags cannot be deleted'/);
   });
   it('records an explicit activation boundary per account and invariant, audited and append-only, idempotent to re-run', () => {
      expect(sql).to.match(/CREATE TABLE IF NOT EXISTS client_integrity_activation/);
      for (const column of ['activation_id', 'account_id', 'code', 'version', 'activated_at timestamp NOT NULL DEFAULT clock_timestamp()']) expect(sql, column).to.include(column);
      expect(sql).to.match(/UNIQUE \(account_id,code,version\)/);
      // One row per existing account for each of the four invariants; re-running adds nothing.
      for (const code of ['three_view_drift', 'unbilled_wrong_business_job', 'tracker_source_lost', 'statement_lines_mismatch']) expect(sql, code).to.include(`('${code}')`);
      expect(sql).to.match(/ON CONFLICT \(account_id,code,version\) DO NOTHING/);
      expect(sql).to.include("ds2_capture_audit('activation_id')");
      expect(sql).to.match(/ds2_audit_immutable BEFORE UPDATE OR DELETE ON client_integrity_activation/);
      expect(sql).to.match(/ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_activation/);
   });
   it('installs audit capture before it seeds the boundaries, and seeds each account and code once at a stable time', () => {
      const seedAt = sql.indexOf('INSERT INTO client_integrity_activation');
      expect(seedAt).to.be.greaterThan(-1);
      for (const trigger of ["ds2_capture_audit('activation_id')", 'ds2_audit_immutable BEFORE UPDATE OR DELETE ON client_integrity_activation',
         'ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_activation']) {
         expect(sql.indexOf(trigger), trigger).to.be.greaterThan(-1).and.lessThan(seedAt);
      }
      expect(sql.indexOf('CREATE TABLE IF NOT EXISTS client_integrity_activation')).to.be.lessThan(seedAt);
      const seed = sql.slice(seedAt);
      // Guarded per account AND code (an account that has a boundary is skipped; one without gets it), not per code alone.
      expect(seed).to.match(/WHERE NOT EXISTS \(SELECT FROM client_integrity_activation x WHERE x\.account_id=a\.account_id AND x\.code=c\.code\)\s+ON CONFLICT \(account_id,code,version\) DO NOTHING;/);
      expect(seed).to.not.match(/WHERE NOT EXISTS \(SELECT FROM client_integrity_activation x WHERE x\.code=c\.code\)/);
      // The time is the code's recorded installation time, never a re-run's clock.
      expect(seed).to.match(/INSERT INTO client_integrity_activation\(account_id,code,activated_at\)\s+SELECT a\.account_id,c\.code,c\.installed_at\s+FROM accounts a\s+CROSS JOIN client_integrity_installation c/);
      expect(seed).to.not.include('clock_timestamp()');
      expect(seed).to.not.include('now()');
      expect(sql.match(/INSERT INTO client_integrity_activation/g)).to.have.length(1);
      expect(sql).to.not.match(/UPDATE client_integrity_activation|DELETE FROM client_integrity_activation|DO UPDATE/i);
   });

   // The two seed statements' semantics, as written in the SQL asserted here:
   //   installation: per code, installed_at = COALESCE(min(activated_at) for the code, now()), ON CONFLICT (code) DO NOTHING;
   //   activation:   per (account, code) with NOT EXISTS, activated_at = the code's installed_at, ON CONFLICT DO NOTHING.
   const CODES_054 = ['three_view_drift', 'unbilled_wrong_business_job', 'tracker_source_lost', 'statement_lines_mismatch'];
   const run054 = (db, accounts, now) => {
      const activationBefore = db.activation.slice(); // INSERT ... SELECT reads the table as it was when the statement began
      for (const code of CODES_054) {
         if (db.installation.some(r => r.code === code)) continue;
         const first = activationBefore.filter(r => r.code === code).map(r => r.activated_at).sort()[0];
         db.installation.push({ code, installed_at: first || now });
      }
      const seededBefore = db.activation.slice();
      for (const account_id of accounts) for (const { code, installed_at } of db.installation) {
         if (seededBefore.some(r => r.account_id === account_id && r.code === code)) continue;
         db.activation.push({ account_id, code, activated_at: installed_at });
      }
      return db;
   };
   const boundaryOf = (db, accountId, code) => (db.activation.find(r => r.account_id === accountId && r.code === code) || {}).activated_at || null;
   // A row counts when the account has no boundary (no row) or it was created at or after the boundary (explain-queries).
   const covered = (db, accountId, code, createdAt) => { const b = boundaryOf(db, accountId, code); return b == null || createdAt >= b; };

   it('records the installation time once, independently of accounts, append-only, and seeds every boundary from it', () => {
      expect(sql).to.match(/CREATE TABLE IF NOT EXISTS client_integrity_installation \(\s+code text PRIMARY KEY[^\n]*\n installed_at timestamp NOT NULL/);
      expect(sql).to.match(/ds2_audit_immutable BEFORE UPDATE OR DELETE ON client_integrity_installation/);
      expect(sql).to.match(/ds2_audit_no_truncate BEFORE TRUNCATE ON client_integrity_installation/);
      const installAt = sql.indexOf('INSERT INTO client_integrity_installation');
      expect(installAt).to.be.greaterThan(sql.indexOf('CREATE TABLE IF NOT EXISTS client_integrity_activation'));
      expect(installAt).to.be.lessThan(sql.indexOf('INSERT INTO client_integrity_activation'));
      const install = sql.slice(installAt, sql.indexOf(';', installAt) + 1);
      expect(install).to.include('COALESCE((SELECT min(x.activated_at) FROM client_integrity_activation x WHERE x.code=c.code),now()::timestamp)');
      expect(install).to.not.match(/FROM accounts|JOIN accounts/); // written whether or not any account exists
      expect(install).to.match(/ON CONFLICT \(code\) DO NOTHING;$/);
      expect(sql).to.not.match(/UPDATE client_integrity_installation|DELETE FROM client_integrity_installation/i);
   });

   it('two accounts: a re-run seeds the account created since with the ORIGINAL boundary and leaves the first account\'s boundary unchanged', () => {
      const db = run054({ installation: [], activation: [] }, [1], '2026-11-28 09:00:00');
      const original = db.activation.map(r => ({ ...r }));
      run054(db, [1, 2], '2026-12-15 12:00:00'); // account 2 was created on 2026-12-01, after the first run
      expect(db.activation.filter(r => r.account_id === 1)).to.deep.equal(original);
      expect(db.activation.filter(r => r.account_id === 2).map(r => r.activated_at)).to.deep.equal(CODES_054.map(() => '2026-11-28 09:00:00'));
      // Account 2's work from 2026-12-01 is at or after its boundary, so the re-run exempts none of it.
      expect(db.activation.filter(r => r.account_id === 2).every(r => '2026-12-01 00:00:00' >= r.activated_at)).to.equal(true);
      run054(db, [1, 2], '2027-01-05 08:00:00');
      expect(db.activation).to.have.length(8); // a third run adds nothing
      expect(db.installation).to.have.length(4);
   });

   it('an empty first run still fixes the boundary: an account created and billed afterwards stays covered after a re-run', () => {
      // First run: no accounts at all. Nothing is seeded per account, but the installation time is recorded.
      const db = run054({ installation: [], activation: [] }, [], '2026-11-28 09:00:00');
      expect(db.activation).to.deep.equal([]);
      expect(db.installation.map(r => r.installed_at)).to.deep.equal(CODES_054.map(() => '2026-11-28 09:00:00'));
      // Account 1 is created on 2026-12-01 and issues a statement on 2026-12-05: no row yet, so it counts.
      const issuedAt = '2026-12-05 10:00:00';
      expect(covered(db, 1, 'statement_lines_mismatch', issuedAt)).to.equal(true);
      // A re-run on 2026-12-20 seeds account 1 with the installation time, not its own later clock...
      run054(db, [1], '2026-12-20 12:00:00');
      expect(boundaryOf(db, 1, 'statement_lines_mismatch')).to.equal('2026-11-28 09:00:00');
      // ...so the statement issued between the two runs is still held to the invariant.
      expect(covered(db, 1, 'statement_lines_mismatch', issuedAt)).to.equal(true);
      expect(covered(db, 1, 'tracker_source_lost', '2026-12-02 08:00:00')).to.equal(true);
      // The old seed (COALESCE over the account rows) would have used the re-run's clock and exempted it.
      expect(issuedAt >= '2026-12-20 12:00:00').to.equal(false);
   });

   it('a database seeded by the earlier version of this file keeps its boundaries as the installation time', () => {
      const db = { installation: [], activation: CODES_054.map(code => ({ account_id: 1, code, activated_at: '2026-11-20 08:00:00' })) };
      run054(db, [1, 2], '2026-12-15 12:00:00');
      expect(db.installation.map(r => r.installed_at)).to.deep.equal(CODES_054.map(() => '2026-11-20 08:00:00'));
      expect(db.activation.filter(r => r.account_id === 2).map(r => r.activated_at)).to.deep.equal(CODES_054.map(() => '2026-11-20 08:00:00'));
   });
   it('is documented in migrations/README.md', () => {
      const readme = fs.readFileSync(path.join(__dirname, '../../../migrations/README.md'), 'utf8');
      expect(readme).to.match(/## 054 /);
      expect(readme).to.include('054.client_integrity_flags.sql');
      expect(readme).to.include('client_integrity_activation');
   });
});
