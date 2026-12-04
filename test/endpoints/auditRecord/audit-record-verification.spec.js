'use strict';
// Which chain verification each Audit record path runs, and that an invalid
// chain still blocks with 409 AUDIT_INTEGRITY_FAILED. No database: the knex stand-ins below
// record the SQL and stop at the first query after verification.
const service = require('../../../src/endpoints/auditRecord/audit-record-service');
const router = require('../../../src/endpoints/auditRecord/audit-record-router');
const pdf = require('../../../src/endpoints/auditRecord/audit-record-pdf');
const storage = require('../../../src/utils/s3');
const entityContext = require('../../../src/endpoints/billingEntities/entity-context');
const { storage: auditStorage } = require('../../../src/utils/auditContext');

const STOP = new Error('stop after verification');
const CUSTOMER = { customer_id: 7, account_id: 1, display_name: 'Audit client' };
const POLICY = { started_at: '2026-01-01T00:00:00.000Z' };
const VALID = { valid: true, checked_events: 12, event_id: '40', hash: 'a'.repeat(64) };
const INVALID = { valid: false, failed_event_id: '33', checked_events: 9 };

// Knex-shaped stand-in. `first()` returns the table's row; awaiting any other query either
// resolves [] or rejects with STOP (so a valid history stops right after its verification).
// raw() records every statement; verification statements take the next result from `results`.
function fakeDb({ results = [], tables = {}, scope = 'outside', calls = [], onAwait = 'stop', available = true } = {}) {
   const query = table => {
      const name = typeof table === 'string' ? table : Object.keys(table)[0];
      let inserted;
      const chain = new Proxy({}, { get(_, prop) {
         if (prop === 'first') return async () => { calls.push({ scope, table: name, op: 'first' }); return tables[name]; };
         if (prop === 'insert') return row => { inserted = row; return chain; };
         if (prop === 'returning') return async () => { calls.push({ scope, table: name, op: 'insert' }); return [inserted]; };
         if (prop === 'then') return (resolve, reject) => onAwait === 'stop' ? reject(STOP) : resolve([]);
         return () => chain;
      } });
      return chain;
   };
   const raw = async (sql, bindings) => {
      calls.push({ scope, sql, bindings, store: auditStorage.getStore() });
      if (sql.includes('to_regprocedure')) return { rows: [{ available }] };
      if (/ds2_verify_audit/.test(sql)) {
         const next = results.shift();
         if (next instanceof Error) throw next;
         return { rows: [{ verification: next }] };
      }
      return { rows: [] };
   };
   return Object.assign(query, { raw, with: query, calls });
}
const verifications = calls => calls.filter(c => /^SELECT (public\.)?ds2_verify_audit/.test(c.sql || ''));

describe('Audit record verification modes', () => {
   describe('service', () => {
      it('history verifies the full chain by default, through the checkpointing full function', async () => {
         const db = fakeDb({ results: [VALID], tables: { customers: CUSTOMER, audit_policy: POLICY } });
         let error; try { await service.history(db, 1, 7); } catch (e) { error = e; }
         expect(error).to.equal(STOP);
         expect(verifications(db.calls).map(c => c.sql)).to.deep.equal(['SELECT ds2_verify_audit_full_checkpoint(?::integer) AS verification']);
         expect(verifications(db.calls)[0].bindings).to.deep.equal([1]);
      });

      it('history uses the incremental function when the caller asks for it', async () => {
         const db = fakeDb({ results: [VALID], tables: { customers: CUSTOMER, audit_policy: POLICY } });
         let error; try { await service.history(db, 1, 7, { verification: 'incremental' }); } catch (e) { error = e; }
         expect(error).to.equal(STOP);
         expect(verifications(db.calls).map(c => c.sql)).to.deep.equal(['SELECT ds2_verify_audit_incremental(?::integer) AS verification']);
      });

      for (const mode of ['incremental', 'full']) {
         it(`an invalid ${mode} result still blocks history with 409 AUDIT_INTEGRITY_FAILED`, async () => {
            const db = fakeDb({ results: [INVALID], tables: { customers: CUSTOMER, audit_policy: POLICY } });
            let error; try { await service.history(db, 1, 7, { verification: mode }); } catch (e) { error = e; }
            expect(error).to.include({ statusCode: 409, code: 'AUDIT_INTEGRITY_FAILED' });
            // Nothing is read after the failed verification.
            expect(db.calls.filter(c => c.table === 'audit_events')).to.deep.equal([]);
         });
      }

      it('refuses an unknown verification mode instead of building SQL from it', async () => {
         const db = fakeDb({ results: [VALID] });
         let error; try { await service.verifyChain(db, 1, 'ds2_verify_audit(1); --'); } catch (e) { error = e; }
         expect(error.message).to.match(/Unknown audit verification mode/);
         expect(db.calls).to.deep.equal([]);
      });

      it('checkpoint() runs outside the billing scope, so it is one autocommit statement with no chain lock', async () => {
         const db = fakeDb({ results: [VALID] });
         const result = await entityContext.run(3, () => service.checkpoint(db, 1, 'full'));
         expect(result).to.deep.equal(VALID);
         const [call] = verifications(db.calls);
         expect(call.sql).to.equal('SELECT ds2_verify_audit_full_checkpoint(?::integer) AS verification');
         expect(call.store.billingScope).to.equal(false);
      });

      it('requireValid passes a valid result through and refuses anything else with 409', () => {
         expect(service.requireValid(VALID)).to.equal(VALID);
         for (const bad of [INVALID, null, {}]) {
            let error; try { service.requireValid(bad); } catch (e) { error = e; }
            expect(error).to.include({ statusCode: 409, code: 'AUDIT_INTEGRITY_FAILED' });
         }
      });

      it('reconstructs tagged snapshot rows in posting order with their composite keys and exact timestamps', async () => {
         const db = fakeDb({ results: [VALID], tables: { customers: CUSTOMER, audit_policy: POLICY }, onAwait: 'empty' });
         const row = { account_id: 1, invoice_id: 12, created_at: '2026-01-02T10:11:12.123456' };
         db.with = () => ({ unionAll: () => [
            { source_table: 'invoice_revisions', row: { ...row, revision: 1 } },
            { source_table: 'invoice_issues', row: { ...row, customer_id: 7 } },
            { source_table: 'invoice_revisions', row: { ...row, revision: 0 } }
         ] });
         const data = await service.history(db, 1, 7, { verification: 'full-snapshot' });
         expect(data.entries.map(e => e.id)).to.deep.equal([
            'legacy:invoice_issues:12', 'legacy:invoice_revisions:12:0', 'legacy:invoice_revisions:12:1'
         ]);
         for (const entry of data.entries) {
            expect(entry.events[0].after_value.created_at_exact).to.equal('2026-01-02 10:11:12.123456');
         }
      });

      for (const available of [true, false]) {
         it(`uses the installed full verifier for record checks (070 available: ${available})`, async () => {
            const db = fakeDb({ results: [VALID], available });
            expect(await service.verify(db, 1)).to.deep.equal(VALID);
            const name = available ? 'ds2_verify_audit_setbased' : 'ds2_verify_audit';
            expect(verifications(db.calls).map(c => c.sql)).to.deep.equal([`SELECT public.${name}(?::integer) AS verification`]);
         });

         it(`archives the full result from the print snapshot (070 available: ${available})`, async () => {
            const db = fakeDb({ results: [VALID], tables: { customers: CUSTOMER, audit_policy: POLICY }, onAwait: 'empty', available });
            const data = await service.history(db, 1, 7, { verification: 'full-snapshot' });
            expect(data.verification).to.deep.equal({ ...VALID, mode: 'full' });
         });
      }
   });

   describe('router', () => {
      const base = '/customer/:customerID/:accountID/:userID';
      const handle = (method, path) => router.stack.find(l => l.route && l.route.path === path && l.route.methods[method]).route.stack[0].handle;
      const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, send(body) { this.body = body; return this; } });
      // Outer statements and the snapshot transaction share one call log, labelled by scope.
      function app({ outside = [], inside = [], tables = {}, onAwait = 'stop' } = {}) {
         const calls = [];
         const all = { customers: CUSTOMER, audit_policy: POLICY, accounts: { account_name: 'Firm' }, ...tables };
         const db = fakeDb({ results: outside, tables: all, calls });
         db.transaction = async fn => fn(fakeDb({ results: inside, tables: all, scope: 'snapshot', calls, onAwait }));
         const req = { params: { customerID: '7', accountID: '1', userID: '2' }, query: {}, body: {},
            user: { user_id: 2, account_id: 1, display_name: 'Ada Admin' }, app: { get: () => db } };
         return { db, calls, req };
      }
      const saved = {};
      beforeEach(() => { Object.assign(saved, { history: service.history, render: pdf.render, putObject: storage.putObject, error: console.error }); });
      afterEach(() => { service.history = saved.history; pdf.render = saved.render; storage.putObject = saved.putObject; console.error = saved.error; });

      it('GET history advances an incremental checkpoint first, then reads a READ ONLY snapshot with incremental verification', async () => {
         const { calls, req } = app({ outside: [VALID] });
         const seen = [];
         service.history = async (trx, a, c, options) => { seen.push({ a, c, options }); return { verification: VALID, entries: [] }; };
         const res = response();
         await handle('get', base)(req, res);
         expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
         expect(verifications(calls).map(c => [c.scope, c.sql])).to.deep.equal([['outside', 'SELECT ds2_verify_audit_incremental(?::integer) AS verification']]);
         expect(calls.find(c => c.scope === 'snapshot').sql).to.equal('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         expect(seen).to.have.length(1);
         expect(seen[0].options).to.include({ verification: 'incremental', limit: 25, offset: 0 });
         expect(res.body.verification).to.deep.equal(VALID);
      });

      it('GET history: an invalid incremental checkpoint result is 409 AUDIT_INTEGRITY_FAILED before any snapshot', async () => {
         const { calls, req } = app({ outside: [INVALID] });
         let histories = 0; service.history = async () => { histories++; return {}; };
         const res = response();
         await handle('get', base)(req, res);
         expect(res.statusCode).to.equal(409);
         expect(res.body).to.include({ status: 409, code: 'AUDIT_INTEGRITY_FAILED' });
         expect(histories).to.equal(0);
         expect(calls.some(c => c.scope === 'snapshot')).to.equal(false);
      });

      it('GET history: a checkpoint that throws is logged, and the snapshot still serves the history with 200', async () => {
         const { calls, req } = app({ outside: [new Error('permission denied for table audit_checkpoints')], inside: [VALID] });
         const seen = [];
         service.history = async (trx, a, c, options) => { seen.push(options); return { verification: VALID, entries: [{ event_id: '40' }] }; };
         const errors = []; console.error = (...args) => errors.push(args.join(' '));
         const res = response();
         await handle('get', base)(req, res);
         console.error = saved.error;
         expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
         expect(res.body).to.deep.equal({ status: 200, verification: VALID, entries: [{ event_id: '40' }] });
         expect(seen).to.have.length(1);
         expect(seen[0]).to.include({ verification: 'incremental' });
         expect(calls.find(c => c.scope === 'snapshot').sql).to.equal('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         expect(errors).to.have.length(1);
         expect(errors[0]).to.include('[audit]').and.include('account 1').and.include('permission denied for table audit_checkpoints');
      });

      it('GET history: a checkpoint that throws still lets the in-snapshot verification block an invalid chain with 409', async () => {
         const { req } = app({ outside: [new Error('canceling statement due to statement timeout')], inside: [INVALID] });
         console.error = () => {};
         const res = response();
         await handle('get', base)(req, res);
         console.error = saved.error;
         expect(res.statusCode).to.equal(409);
         expect(res.body.code).to.equal('AUDIT_INTEGRITY_FAILED');
      });

      it('GET history: a valid or invalid checkpoint result logs nothing', async () => {
         for (const [outcome, status] of [[VALID, 200], [INVALID, 409]]) {
            const { req } = app({ outside: [outcome] });
            service.history = async () => ({ verification: VALID, entries: [] });
            const errors = []; console.error = (...args) => errors.push(args.join(' '));
            const res = response();
            await handle('get', base)(req, res);
            console.error = saved.error;
            expect(res.statusCode).to.equal(status);
            expect(errors).to.deep.equal([]);
         }
      });

      it('GET history: an invalid incremental result inside the snapshot is 409 too', async () => {
         const { calls, req } = app({ outside: [VALID], inside: [INVALID] });
         const res = response();
         await handle('get', base)(req, res);
         expect(res.statusCode).to.equal(409);
         expect(res.body.code).to.equal('AUDIT_INTEGRITY_FAILED');
         expect(verifications(calls).map(c => [c.scope, c.sql])).to.deep.equal([
            ['outside', 'SELECT ds2_verify_audit_incremental(?::integer) AS verification'],
            ['snapshot', 'SELECT ds2_verify_audit_incremental(?::integer) AS verification']]);
      });

      it('GET history: a missing customer is 404 without running any verification', async () => {
         const { calls, req } = app({ outside: [VALID], tables: { customers: undefined, audit_events: undefined } });
         const res = response();
         await handle('get', base)(req, res);
         expect(res.statusCode).to.equal(404);
         expect(verifications(calls)).to.deep.equal([]);
      });

      for (const result of [VALID, INVALID]) {
         it(`GET /verify runs the full checkpointing check and reports valid:${result.valid} with 200`, async () => {
            const { calls, req } = app({ outside: [result] });
            const res = response();
            await handle('get', base + '/verify')(req, res);
            expect(res.statusCode).to.equal(200);
            expect(res.body).to.deep.equal({ status: 200, verification: result });
            expect(verifications(calls).map(c => [c.scope, c.sql])).to.deep.equal([['outside', 'SELECT ds2_verify_audit_full_checkpoint(?::integer) AS verification']]);
         });
      }

      function printStubs() {
         const puts = [];
         pdf.render = async () => ({ body: Buffer.from('%PDF-stub'), document_sha256: 'd'.repeat(64), content_sha256: 'c'.repeat(64) });
         storage.putObject = async key => { puts.push(key); };
         return puts;
      }

      it('POST records uses the set-based full verifier once in the snapshot and archives its result and anchor', async () => {
         const { calls, req } = app({ inside: [VALID], outside: [VALID], onAwait: 'empty' });
         const puts = printStubs();
         service.history = (trx, a, c, options) => {
            expect(options).to.include({ verification: 'full-snapshot', limit: null, offset: 0 });
            return saved.history(trx, a, c, options);
         };
         let finishEvidence, archived;
         const pendingEvidence = new Promise(resolve => { finishEvidence = resolve; });
         const put = storage.putObject;
         storage.putObject = async (key, body) => {
            await put(key);
            if (key.endsWith('.json')) {
               archived = JSON.parse(body).data;
               await pendingEvidence;
            }
         };
         const res = response();
         const send = res.send;
         res.send = body => { calls.push({ op: 'send' }); return send.call(res, body); };
         const printing = handle('post', base + '/records')(req, res);
         try {
            await new Promise(resolve => setImmediate(resolve));
            expect(puts).to.have.length(2);
            expect(calls.some(c => c.op === 'insert')).to.equal(false);
         } finally {
            finishEvidence();
            await printing;
         }
         expect(res.statusCode, JSON.stringify(res.body)).to.equal(201);
         expect(archived.verification).to.deep.equal({ ...VALID, mode: 'full' });
         expect(res.body.record).to.include({ chain_event_id: VALID.event_id, chain_hash: VALID.hash });
         expect(calls.filter(c => c.op === 'insert').map(c => c.table)).to.deep.equal(['audit_records']);
         expect(calls.find(c => c.scope === 'snapshot').sql).to.equal('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         const checks = verifications(calls);
         expect(checks.map(c => [c.scope, c.sql, c.bindings])).to.deep.equal([
            ['snapshot', 'SELECT public.ds2_verify_audit_setbased(?::integer) AS verification', [1]],
            ['outside', 'SELECT ds2_verify_audit_incremental(?::integer) AS verification', [1]]]);
         const sent = calls.findIndex(c => c.op === 'send');
         expect(calls.findIndex(c => c.op === 'insert')).to.be.below(sent);
         expect(sent).to.be.below(calls.indexOf(checks[1]));
      });

      it('POST records: the set-based full check refuses an invalid snapshot with 409 and nothing stored', async () => {
         const { calls, req } = app({ inside: [INVALID] });
         const puts = printStubs();
         const res = response();
         await handle('post', base + '/records')(req, res);
         expect(res.statusCode).to.equal(409);
         expect(res.body.code).to.equal('AUDIT_INTEGRITY_FAILED');
         expect(verifications(calls).map(c => [c.scope, c.sql])).to.deep.equal([['snapshot', 'SELECT public.ds2_verify_audit_setbased(?::integer) AS verification']]);
         expect(puts).to.deep.equal([]);
         expect(calls.filter(c => c.op === 'insert')).to.deep.equal([]);
      });

      it('POST records: a failed checkpoint after the record is stored is logged and does not fail the print', async () => {
         for (const outcome of [new Error('database fault'), INVALID]) {
            const { req } = app({ outside: [outcome] });
            printStubs();
            service.history = async () => ({ verification: VALID, billing_entity_id: null, entries: [] });
            const errors = []; console.error = (...args) => errors.push(args.join(' '));
            const res = response();
            await handle('post', base + '/records')(req, res);
            await new Promise(resolve => setImmediate(resolve)); // allow the detached checkpoint to log
            console.error = saved.error;
            expect(res.statusCode).to.equal(201);
            expect(errors.some(e => e.includes('[audit]'))).to.equal(true);
         }
      });
   });
});
