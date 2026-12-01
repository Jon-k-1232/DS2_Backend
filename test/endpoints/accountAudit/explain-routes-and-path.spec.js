'use strict';
// Explainer routes (roles, shape, errors), the finalize refusal over HTTP, and the end-to-end path:
// bad dummy state -> the real loader and detectors see it -> the real fix service changes it ->
// the issue clears -> an integrity flag opens, blocks, and clears.
const express = require('express');
const request = require('supertest');
const { buildStubDb } = require('../billingReview/_stubDb');
const { fixture, line: fixtureLine } = require('../billingRules/_fixture');
const { ruleError } = require('../../../src/endpoints/payments/ledger-helpers');
const explainRouter = require('../../../src/endpoints/accountAudit/explain/explain-router');
const explainService = require('../../../src/endpoints/accountAudit/explain/explain-service');
const logic = require('../../../src/endpoints/accountAudit/explain/explain-logic');
const queries = require('../../../src/endpoints/accountAudit/explain/explain-queries');
const recheck = require('../../../src/endpoints/billingRules/recheck');
const flags = require('../../../src/endpoints/accountAudit/integrity/integrity-flags');
const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');

// The route's own handler (after its guards), served over real HTTP.
function serve(router, method, routePath, { db = {}, user = { user_id: 3, account_id: 9001, access_level: 'admin' } } = {}) {
   const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods[method]);
   expect(layer, `${method} ${routePath} is registered`).to.not.equal(undefined);
   const handler = layer.route.stack[layer.route.stack.length - 1].handle;
   const app = express();
   app.set('db', db);
   app[method](routePath, (req, res, next) => { req.user = user; next(); }, express.json(), handler);
   return app;
}
const guardsOf = (router, method, routePath) => router.stack.find(l => l.route && l.route.path === routePath && l.route.methods[method])
   .route.stack.map(s => s.handle.allowedRoles).filter(Boolean);

describe('explain routes', () => {
   const EXPLAIN = '/explain/:customerID/:accountID/:userID';
   const ACK = '/flags/:flagId/acknowledge/:accountID/:userID';
   const original = { explain: explainService.explain, acknowledge: flags.acknowledge };
   afterEach(() => {
      explainService.explain = original.explain;
      flags.acknowledge = original.acknowledge;
   });

   it('explain is open to managers and up; acknowledge is admin only', () => {
      const [explainRoles] = guardsOf(explainRouter, 'get', EXPLAIN);
      expect(explainRoles).to.include.members(['manager', 'admin', 'super admin']);
      const [ackRoles] = guardsOf(explainRouter, 'post', ACK);
      expect(ackRoles).to.deep.equal(['admin', 'super admin']);
      expect(ackRoles).to.not.include('manager');
   });

   it('is registered ahead of the super-admin gate, so Manager+ can reach it', () => {
      const accountAudit = require('../../../src/endpoints/accountAudit/account-audit-router');
      const explainAt = accountAudit.stack.findIndex(l => l.handle && (l.handle === explainRouter || l.handle.stack === explainRouter.stack));
      const gateAt = accountAudit.stack.findIndex(l => l.handle && Array.isArray(l.handle.allowedRoles) && l.handle.allowedRoles.join() === 'super admin');
      const whoamiAt = accountAudit.stack.findIndex(l => l.route && l.route.path === '/whoami/:accountID/:userID');
      expect(explainAt).to.be.greaterThan(-1);
      expect(gateAt).to.be.greaterThan(explainAt);
      expect(whoamiAt).to.be.greaterThan(gateAt); // the pre-existing audit routes stay super-admin only
   });

   it('GET explain passes the client and optional business to the read-only service', async () => {
      const seen = [];
      explainService.explain = async (db, accountId, customerId, options) => { seen.push([accountId, customerId, options]); return { customerId, timeline: [], issues: [], summary: { issues: 0, money: 0 } }; };
      const app = serve(explainRouter, 'get', EXPLAIN);
      const one = await request(app).get('/explain/7/9001/3?entityId=2');
      expect(one.status).to.equal(200);
      expect(one.body).to.include({ status: 200, customerId: 7 });
      const all = await request(app).get('/explain/7/9001/3');
      expect(all.status).to.equal(200);
      // No workThroughDate: the grid's default period, through today's billing date.
      const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');
      const today = { billingDate: billingDateToday(), workThroughDate: billingDateToday() };
      expect(seen).to.deep.equal([[9001, 7, { entityId: 2, period: today, userId: 3 }], [9001, 7, { entityId: null, period: today, userId: 3 }]]);
   });

   it('names the authenticated requester in the acknowledgement link, not the userID in the URL', async () => {
      const seen = [];
      explainService.explain = async (db, accountId, customerId, options) => { seen.push(options.userId); return { customerId, timeline: [], issues: [], summary: { issues: 0, money: 0 } }; };
      const app = serve(explainRouter, 'get', EXPLAIN);
      // A stale id and a nonnumeric id in the URL; the signed-in admin is user 3.
      expect((await request(app).get('/explain/7/9001/99')).status).to.equal(200);
      expect((await request(app).get('/explain/7/9001/abc')).status).to.equal(200);
      expect(seen).to.deep.equal([3, 3]);
      const fix = logic.FIX.reviewTrackerSource({ customerId: 7, entityId: 1 }, [11], 4, { accountId: 9001, userId: seen[1] });
      expect(fix.acknowledge).to.deep.equal({ method: 'POST', route: '/accountAudit/flags/4/acknowledge/9001/3', adminOnly: true });
   });

   it('rejects a bad business id with 400, an unknown client with 404 and hides internal errors', async () => {
      const app = serve(explainRouter, 'get', EXPLAIN);
      explainService.explain = async () => { throw new Error('should not be reached'); };
      expect((await request(app).get('/explain/7/9001/3?entityId=abc')).status).to.equal(400);
      explainService.explain = async () => { throw ruleError('Customer not found.', 404); };
      const missing = await request(app).get('/explain/7/9001/3');
      expect(missing.status).to.equal(404);
      expect(missing.body.message).to.equal('Customer not found.');
      explainService.explain = async () => { throw new Error('connection to db-host:5432 refused'); };
      const originalError = console.error; console.error = () => {};
      try {
         const broken = await request(app).get('/explain/7/9001/3');
         expect(broken.status).to.equal(500);
         expect(broken.body.message).to.not.include('db-host');
      } finally { console.error = originalError; }
   });

   it('POST acknowledge passes the reason and the acting admin, and answers with the resolved flag', async () => {
      const seen = [];
      flags.acknowledge = async (db, args) => { seen.push(args); return { flag_id: 5, customer_id: 7, billing_entity_id: 1, code: 'three_view_drift',
         resolved_at: new Date('2026-11-28T10:00:00Z'), resolved_by_user_id: 3, resolution_reason: args.reason }; };
      const app = serve(explainRouter, 'post', ACK);
      const res = await request(app).post('/flags/5/acknowledge/9001/3').send({ reason: 'Accountant reviewed' });
      expect(res.status).to.equal(200);
      expect(res.body.flag).to.include({ flagId: 5, customerId: 7, code: 'three_view_drift', resolvedByUserId: 3, resolutionReason: 'Accountant reviewed' });
      expect(seen).to.deep.equal([{ accountId: 9001, flagId: '5', userId: 3, reason: 'Accountant reviewed' }]);
   });

   it('POST acknowledge turns a rule refusal into its status (reason too short, already resolved)', async () => {
      flags.acknowledge = original.acknowledge;
      const db = buildStubDb({ client_integrity_flags: [{ flag_id: 5, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'three_view_drift', resolved_at: new Date() }] });
      const app = serve(explainRouter, 'post', ACK, { db });
      expect((await request(app).post('/flags/5/acknowledge/9001/3').send({ reason: 'ab' })).status).to.equal(400);
      expect((await request(app).post('/flags/5/acknowledge/9001/3').send({ reason: 'long enough reason' })).status).to.equal(409);
      expect((await request(app).post('/flags/99/acknowledge/9001/3').send({ reason: 'long enough reason' })).status).to.equal(404);
   });
});

describe('finalize and CSV refuse a client with an open integrity flag', () => {
   const REFUSAL = 'Integrity check failed: three_view_drift. Open Explain this account to fix, or an admin can acknowledge with a reason.';
   const CREATE = '/createInvoice/:accountID/:userID';
   const makeDb = () => buildStubDb({
      accounts: [{ account_id: 9001, account_name: 'Dummy Firm' }],
      customers: [{ customer_id: 7, account_id: 9001, display_name: 'Dummy Client', business_name: null }],
      timesheet_entries: [],
      client_integrity_flags: [{ flag_id: 1, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'three_view_drift', detail: '{}' }]
   });
   const body = settings => ({ invoiceConfiguration: { invoicesToCreate: [{ customer_id: 7 }], invoiceCreationSettings: settings } });
   const silence = async fn => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };

   for (const [mode, settings] of [['finalize', { isFinalized: true }], ['CSV', { isCsvOnly: true }]]) {
      it(`${mode} answers 409 with the integrity message and the flagged client`, async () => {
         const invoiceRouter = require('../../../src/endpoints/invoice/invoice-router');
         const app = serve(invoiceRouter, 'post', CREATE, { db: makeDb() });
         const res = await silence(() => request(app).post('/createInvoice/9001/3').send(body(settings)));
         expect(res.status).to.equal(409);
         expect(res.body.message).to.equal(REFUSAL);
         expect(res.body).to.include({ status: 409, code: 'INTEGRITY_FLAG_OPEN' });
         expect(res.body.customerIds).to.deep.equal([7]);
         expect(res.body.flagCodes).to.deep.equal(['three_view_drift']);
      });
   }
});

// ── the path: dummy state -> real loader -> real fix service -> clear ───────────────────────────
describe('explain, fix, clear: one dummy client from bad state to clean', () => {
   const ACCOUNT = fixtureLine.accountId, CUSTOMER = 6, ENTITY = 1;
   const period = { billingDate: '2026-11-28', workThroughDate: '2026-11-28' };
   const work = (transactionId, o = {}) => ({ account_id: ACCOUNT, transaction_id: transactionId, customer_id: CUSTOMER, customer_job_id: 3, logged_for_user_id: 8,
      general_work_description_id: 2, transaction_date: '2026-11-10', total_transaction: '40.00', is_transaction_billable: true, customer_invoice_id: null, retainer_id: null, ...o });

   // A stand-in for PostgreSQL that serves BOTH the explainer's loader and the re-check's candidate query from the one stub
   // store, so the fix the service writes is what the next read sees. The SQL itself is not executed here (no database in
   // the unit run): the loader function, its bindings, the detectors and the fix service are the real ones.
   function world(rows, { jobEntity = null } = {}) {
      const tables = fixture([], false)._store;
      tables.users = [{ account_id: ACCOUNT, user_id: 8 }];
      tables.customer_jobs[0].customer_id = CUSTOMER;
      tables.customer_jobs[0].billing_entity_id = jobEntity;
      tables.customer_transactions = rows;
      tables.client_integrity_flags = [];
      let db;
      // Unlisted work is not billable for this business (fixture(…, false)); "Consulting" (work description 2) is unlisted.
      const refused = t => t.general_work_description_id === 2 ? ['Unlisted work'] : [];
      const store = () => db._store.customer_transactions;
      db = buildStubDb(tables, (sql, bindings) => {
         if (sql.includes('jsonb_to_recordset')) return { rows: [] }; // the grid's newest-statement query: this client has no statements
         if (!/\blines AS \(/.test(sql)) return undefined;
         // The explainer's loader (queries.loadLines) selects every column; the pre-bill load's narrowed query
         // (detectorsOnly) leaves out the ones only Explain shows. Both are served from the same store rows.
         const full = sql.includes('tracker_link_entry_ids');
         const narrowed = !full && sql.includes("CASE WHEN t.job_description ~ '^[0-9]{4}'");
         if (full || narrowed) {
            const eligible = queries.eligibility(period).test;
            const inPeriod = t => eligible({ transaction_date: t.transaction_date, priced_job: true, recurring: false, skipped: false });
            const unbilledOnly = sql.includes('x.customer_invoice_id IS NULL AND x.is_transaction_billable AND');
            const every = sql.includes('OR true)'); // period 'any': every unbilled line, whatever its date
            const out = store().filter(t => (!unbilledOnly || (t.customer_invoice_id == null && t.is_transaction_billable)) &&
               (t.customer_invoice_id != null || every || inPeriod(t)))
               .map(t => ({ transaction_id: t.transaction_id, customer_id: t.customer_id, entity_id: ENTITY, customer_invoice_id: t.customer_invoice_id,
                  is_transaction_billable: t.is_transaction_billable, total_transaction: t.total_transaction, quantity: 1, transaction_type: 'time',
                  transaction_date: t.transaction_date, notes: '', customer_job_id: t.customer_job_id, job_entity_id: db._store.customer_jobs[0].billing_entity_id,
                  category_entity_id: null, job_label: 'Annual', rule_reasons: refused(t), tracker_reasons: [], source_timesheet_entry_id: null,
                  tracker_link_entry_ids: null, after_branch: true, ...(sql.includes('AS in_period') ? { in_period: inPeriod(t) } : {}) }));
            if (full) return { rows: out };
            const dropped = ['transaction_id', 'total_transaction', 'quantity', 'transaction_type', 'source_timesheet_entry_id', 'tracker_link_entry_ids', 'after_branch', 'in_period'];
            return { rows: out.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !dropped.includes(k)))) };
         }
         // The re-check's candidates: unbilled billable lines the rules refuse.
         const all = store().filter(t => t.customer_invoice_id == null && t.is_transaction_billable && refused(t).length)
            .map(t => ({ transactionId: t.transaction_id, customerId: t.customer_id, date: t.transaction_date, amount: t.total_transaction, reasons: refused(t), wrong: false }));
         return { rows: bindings.length === 3 ? all : all.filter(r => r.transactionId === bindings[2]) };
      });
      return db;
   }
   const gridRow = { customer_id: CUSTOMER, billing_entity_id: ENTITY, lastWorkThrough: '2026-10-31', openDraftId: null };
   const chip = async db => (await explainService.preBillChecks(db, ACCOUNT, [gridRow], { period })).get(`${CUSTOMER}:${ENTITY}`);

   it('a line the rules refuse shows as an issue and on the chip, the re-check service fixes it, and both clear', async () => {
      const db = world([work(1), work(2, { general_work_description_id: 9 }), work(3, { transaction_date: '2026-12-15' })]);
      // Line 3 is dated after this statement's period: it cannot be on the next statement, so it raises nothing.
      const before = await queries.loadLines(db, ACCOUNT, [CUSTOMER], { entityId: ENTITY, period });
      expect(before.map(l => l.transaction_id)).to.deep.equal([1, 2]);
      const [issue] = logic.detectUnbilledNotBillableType(before);
      expect(issue).to.include({ code: 'unbilled_not_billable_type', affectsNextStatement: true });
      expect(issue.refs).to.deep.equal([{ kind: 'transaction', id: 1 }]);
      expect(issue.suggestedFix.action).to.equal('recheck_not_billable');
      expect(await chip(db)).to.deep.equal({ count: 1, codes: ['unbilled_not_billable_type'] });

      // The re-check service works on every unbilled billable line the rules refuse, whatever its date, so it fixes
      // line 3 as well. Only the current-period chip (asserted above and below) leaves line 3 out.
      const results = await recheck(db, ACCOUNT, 8, { dryRun: false, entityId: ENTITY, reason: 'Rules updated' });
      expect(results.map(r => [r.transactionId, r.applied])).to.deep.equal([[1, true], [3, true]]);
      expect(db._store.customer_transactions.find(t => t.transaction_id === 1).is_transaction_billable).to.equal(false);
      expect(db._store.customer_transactions.find(t => t.transaction_id === 3).is_transaction_billable).to.equal(false);

      const after = await queries.loadLines(db, ACCOUNT, [CUSTOMER], { entityId: ENTITY, period });
      expect(logic.detectUnbilledNotBillableType(after)).to.deep.equal([]);
      expect(await chip(db)).to.deep.equal({ count: 0, codes: [] });
   });

   it('a line on another business\'s job opens a flag that blocks finalize; moving it clears the flag', async () => {
      const db = world([work(4, { general_work_description_id: 9 })], { jobEntity: 2 });
      const scope = { accountId: ACCOUNT, entityId: ENTITY, customerId: CUSTOMER };
      const facts = lines => ({ engine: { invoiceTotal: 40, preCreditTotal: 40, outstanding: 0 }, audit: { totals: { audit_balance: 40, outstanding_invoices: 0 } }, ar: 0, lines, statements: [] });

      const wrong = await queries.loadLines(db, ACCOUNT, [CUSTOMER], { entityId: ENTITY, period });
      expect(logic.detectWrongBusinessJob(wrong).find(i => i.stage === 'unbilled').suggestedFix.action).to.equal('move_to_allowed_job');
      const failed = checks.evaluate(facts(wrong));
      expect(failed.failures.map(f => f.code)).to.deep.equal(['unbilled_wrong_business_job']);
      await flags.applyResults(db, { ...scope, ...failed });
      const refused = await flags.assertNoOpenFlags(db, ACCOUNT, [CUSTOMER], ENTITY).catch(e => e);
      expect(refused.statusCode).to.equal(409);
      expect(refused.message).to.match(/^Integrity check failed: unbilled_wrong_business_job\. Open Explain this account to fix/);

      // The fix: the line moves to a job its business may bill (here, the job's owning business becomes the line's).
      db._store.customer_jobs[0].billing_entity_id = ENTITY;
      const moved = await queries.loadLines(db, ACCOUNT, [CUSTOMER], { entityId: ENTITY, period });
      expect(logic.detectWrongBusinessJob(moved)).to.deep.equal([]);
      const recheckResult = checks.evaluate(facts(moved));
      expect(recheckResult.failures).to.deep.equal([]);
      const applied = await flags.applyResults(db, { ...scope, ...recheckResult });
      expect(applied.cleared).to.have.length(1);
      expect(await flags.assertNoOpenFlags(db, ACCOUNT, [CUSTOMER], ENTITY).then(() => 'allowed')).to.equal('allowed');
   });

   it('a future-dated line on another business\'s job is visible in Explain with its fix and still trips the guard, yet is absent from the current chip and balances', async () => {
      const db = world([work(7, { general_work_description_id: 9, transaction_date: '2026-12-15' })], { jobEntity: 2 });
      const every = await queries.loadLines(db, ACCOUNT, [CUSTOMER], { entityId: ENTITY, period: 'any', pricePeriod: period });
      expect(every.map(l => [l.transaction_id, l.in_period])).to.deep.equal([[7, false]]); // loaded, and marked as outside today's statement

      const rows = { invoices: [], payments: [], writeoffs: [], transactions: [], retainers: [], retainerEvents: [], corrections: [] };
      const part = explainService.explainScope({ customer: { customer_id: CUSTOMER, display_name: 'Dummy Client' }, entity: { billing_entity_id: ENTITY, name: 'Main' },
         rows, lines: every, statements: [], drafts: [], legacyGate: false, engine: null });
      const issue = part.issues.find(i => i.code === 'wrong_business_job');
      expect(issue, 'Explain shows the offending line').to.not.equal(undefined);
      expect(issue.refs).to.deep.equal([{ kind: 'transaction', id: 7 }]);
      expect(issue.suggestedFix.action).to.equal('move_to_allowed_job');
      expect(issue).to.include({ affectsNextStatement: false, outsidePeriod: true });
      expect(part.unbilled).to.deep.equal({ lines: 0, hours: 0, amount: 0 }); // not priced into today's balance

      // The guard checks every unbilled line, so it would refuse finalize on it...
      const facts = { engine: { invoiceTotal: 0, preCreditTotal: 0, outstanding: 0 }, audit: { totals: { audit_balance: 0, outstanding_invoices: 0 } }, ar: 0, statements: [] };
      expect(checks.evaluate({ ...facts, lines: every }).failures.map(f => f.code)).to.deep.equal(['unbilled_wrong_business_job']);
      // ...while the current-period chip stays quiet.
      expect(await chip(db)).to.deep.equal({ count: 0, codes: [] });
   });

   it('late work shows on the chip and clears once the entries are billed', async () => {
      const db = world([work(5, { general_work_description_id: 9, transaction_date: '2026-10-15' })]);
      expect((await chip(db)).codes).to.deep.equal(['late_work']);
      db._store.customer_transactions[0].customer_invoice_id = 12; // the next statement billed it
      expect((await chip(db)).codes).to.deep.equal([]);
   });
});
