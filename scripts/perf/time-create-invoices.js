'use strict';
/* eslint-disable no-console */
// Where does the Create invoices grid spend its time? Calls the REAL handler of
//    GET /invoices/createInvoice/AccountsWithBalance/:accountID/:userID?checks=deferred
// in-process (no socket), as scripts/perf/compare-prebill.js does, with the current code only: no reference
// implementation, no EXPLAIN. Phase timings come from src/utils/phaseTiming (hooks.onPhase).
//
//    ACCOUNT_ID=1 USER_ID=21 RUNS=5 WARMUP=1 PG_POOL_MAX=6 node scripts/perf/time-create-invoices.js
//    (ENTITY_ID=<business id> is optional; the arguments  ACCOUNT_ID=1 RUNS=3  may also be given as KEY=VALUE.)
//
// Prints ONE JSON object: route ms per run and median, grid rows and SQL query count per run, and per-phase
// median durations sorted by duration. Numbers and phase names only: no names, rows, notes, ids or SQL text.
//
// Target: the local test database 127.0.0.1:5433/ds2_local only (same as compare-prebill.js); the session is
// read-only and the database user and password are read from the worktree's .env.local at run time.
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

for (const arg of process.argv.slice(2)) { // KEY=VALUE arguments override the environment
   const m = /^([A-Z_]+)=(.*)$/.exec(arg);
   if (m) process.env[m[1]] = m[2];
}

const root = path.resolve(__dirname, '../..');
const TARGET = Object.freeze({ host: '127.0.0.1', port: 5433, database: 'ds2_local' });
const posInt = (name, dflt, min) => {
   const raw = process.env[name];
   if (raw === undefined || raw === '') return dflt;
   const n = Number(raw);
   if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}.`);
   return n;
};
const ACCOUNT = posInt('ACCOUNT_ID', 1, 1);
const USER = posInt('USER_ID', 21, 0);
const ENTITY = process.env.ENTITY_ID ? posInt('ENTITY_ID', null, 1) : null;
const RUNS = posInt('RUNS', 5, 1);
const WARMUP = posInt('WARMUP', 1, 0);
const POOL_MAX = posInt('PG_POOL_MAX', 6, 1);
process.env.PG_POOL_MAX = String(POOL_MAX);

process.env.NODE_ENV = 'test';
require('../../test/setup'); // test mode, no outbound switches; refuses any non-local socket
require('../../src/utils/auditContext'); // entity scope + search path per query, as in the server

const scope = require('../../src/endpoints/billingEntities/entity-context');
const phaseTiming = require('../../src/utils/phaseTiming');

function connect() {
   const envPath = path.join(root, '.env.local');
   if (!fs.existsSync(envPath)) throw new Error('.env.local is missing from the worktree root.');
   const env = require('dotenv').parse(fs.readFileSync(envPath));
   if (!env.DATABASE_USER) throw new Error('.env.local defines no DATABASE_USER.');
   return require('knex')({ client: 'pg', pool: { min: 0, max: POOL_MAX },
      connection: { ...TARGET, user: env.DATABASE_USER, password: env.DATABASE_PASSWORD, ssl: false,
         options: '-c default_transaction_read_only=on' } });
}

async function verifyTarget(db) {
   const c = db.client.config.connection;
   if (c.host !== TARGET.host || Number(c.port) !== TARGET.port || c.database !== TARGET.database) throw new Error('Refusing: connection is not the local test database.');
   const { rows: [s] } = await db.raw("SELECT current_database() AS db, inet_server_port() AS port, current_setting('default_transaction_read_only') AS ro");
   if (s.db !== TARGET.database || ![5432, 5433].includes(Number(s.port)) || s.ro !== 'on') throw new Error('Refusing: server reports an unexpected database, port or a writable session.');
}

const ROUTE = '/createInvoice/AccountsWithBalance/:accountID/:invoiceID';
function routeHandler() {
   const router = require('../../src/endpoints/invoice/invoice-router');
   const layer = router.stack.find(l => l.route && l.route.path === ROUTE && l.route.methods.get);
   if (!layer) throw new Error('The AccountsWithBalance route is not registered.');
   return layer.route.stack[layer.route.stack.length - 1].handle;
}

// One call of the real handler, behind the per-request middleware app.js puts in front of it. Only
// authentication is replaced, by an admin user of the account. Returns status, row count, ms (no body).
async function callRoute(handler, db) {
   const auditContext = require('../../src/utils/auditContext');
   const { enforceAccountId } = require('../../src/endpoints/auth/account-scope');
   const urlPath = `/createInvoice/AccountsWithBalance/${ACCOUNT}/${USER}`;
   const warn = console.warn, error = console.error;
   let warnings = 0;
   console.warn = () => { warnings++; }; console.error = () => { warnings++; }; // counted, never printed
   try {
      const t0 = performance.now();
      const { status, body } = await new Promise((resolve, reject) => {
         let code = 200;
         const res = { headersSent: false, status(c) { code = c; return res; }, send(b) { res.headersSent = true; resolve({ status: code, body: b }); return res; },
            json(b) { return res.send(b); }, setHeader() {}, set() { return res; }, on() { return res; } };
         // readHandler opts into the server's cancellable SQL path only with a request signal.
         const req = { signal: new AbortController().signal, method: 'GET', path: urlPath, url: urlPath, originalUrl: `/invoices${urlPath}`,
            params: { accountID: String(ACCOUNT), invoiceID: String(USER) },
            query: { checks: 'deferred', ...(ENTITY == null ? {} : { entityId: String(ENTITY) }) }, body: {}, headers: {},
            user: { user_id: USER, account_id: ACCOUNT, access_level: 'admin' }, app: { get: k => (k === 'db' ? db : undefined) } };
         const fail = err => reject(err || new Error('the route called next()'));
         try {
            auditContext.middleware(req, res, () => enforceAccountId(req, res, () =>
               Promise.resolve(scope.middleware(req, res, () => Promise.resolve(handler(req, res, fail)).catch(reject))).catch(reject), req.params.accountID));
         } catch (err) { reject(err); }
      });
      const data = body && body.outstandingBalanceList && body.outstandingBalanceList.activeOutstandingBalancesData;
      return { ms: performance.now() - t0, status, rows: data && data.activeOutstandingBalances ? data.activeOutstandingBalances.length : 0,
         gridRows: data && data.grid && Array.isArray(data.grid.rows) ? data.grid.rows.length : null, warnings };
   } finally {
      console.warn = warn; console.error = error;
   }
}

/** One measured call: the phase events (name, start, ms only) and the SQL statements issued meanwhile (count only). */
async function measured(handler, db) {
   const events = [];
   let queries = 0;
   const onQuery = () => { queries++; };
   db.on('query', onQuery);
   phaseTiming.hooks.onPhase = e => { events.push({ name: e.name, start: e.start, ms: e.ms }); };
   try {
      const r = await callRoute(handler, db);
      return { r, events, queries };
   } finally {
      phaseTiming.hooks.onPhase = null;
      db.removeListener('query', onQuery);
   }
}

const r1 = n => (n == null ? null : +n.toFixed(1));
const median = list => {
   if (!list.length) return null;
   const s = [...list].sort((a, b) => a - b), m = s.length >> 1;
   return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Per run and phase name: occurrences, the longest one, offsets of the first start and last end from route start. */
function perRunPhases(events) {
   const route = events.find(e => e.name === 'route');
   const t0 = route ? route.start : Math.min(...events.map(e => e.start));
   const byName = new Map();
   for (const e of events) {
      const p = byName.get(e.name) || { count: 0, ms: 0, totalMs: 0, startMs: Infinity, endMs: -Infinity };
      p.count++; p.totalMs += e.ms; p.ms = Math.max(p.ms, e.ms);
      p.startMs = Math.min(p.startMs, e.start - t0); p.endMs = Math.max(p.endMs, e.start - t0 + e.ms);
      byName.set(e.name, p);
   }
   return byName;
}

async function main() {
   const db = connect();
   const result = { target: `${TARGET.host}:${TARGET.port}/${TARGET.database}`, accountId: ACCOUNT, userId: USER,
      entityId: ENTITY, runs: RUNS, warmup: WARMUP, poolMax: POOL_MAX, query: 'checks=deferred' };
   try {
      await verifyTarget(db);
      const handler = routeHandler();
      for (let i = 0; i < WARMUP; i++) await callRoute(handler, db); // not reported
      const perRun = [];
      for (let i = 0; i < RUNS; i++) {
         const { r, events, queries } = await measured(handler, db);
         perRun.push({ status: r.status, routeMs: r1(r.ms), gridRows: r.gridRows ?? r.rows, rows: r.rows, sqlQueries: queries, warnings: r.warnings,
            phases: perRunPhases(events) });
      }
      const names = [...new Set(perRun.flatMap(x => [...x.phases.keys()]))];
      const phases = names.map(name => {
         const seen = perRun.map(x => x.phases.get(name)).filter(Boolean);
         const med = f => r1(median(seen.map(f)));
         return { phase: name, medianMs: med(p => p.ms), medianStartMs: med(p => p.startMs), medianEndMs: med(p => p.endMs),
            occurrencesPerRun: med(p => p.count), medianTotalMsAllOccurrences: med(p => p.totalMs), runsSeen: seen.length };
      }).sort((a, b) => b.medianMs - a.medianMs);
      const times = perRun.map(x => x.routeMs);
      Object.assign(result, {
         note: 'ms. medianMs = median over runs of the longest occurrence of the phase (per-business phases occur once per business); startMs/endMs are offsets from the route start; phases overlap, so they do not add up to the route time',
         allStatus200: perRun.every(x => x.status === 200),
         route: { medianMs: r1(median(times)), minMs: r1(Math.min(...times)), maxMs: r1(Math.max(...times)), msPerRun: times },
         gridRowsPerRun: perRun.map(x => x.gridRows), rowsPerRun: perRun.map(x => x.rows),
         sqlQueriesPerRun: perRun.map(x => x.sqlQueries), warningsPerRun: perRun.map(x => x.warnings),
         phases
      });
   } finally {
      phaseTiming.hooks.onPhase = null;
      await db.destroy();
   }
   console.log(JSON.stringify(result, null, 2));
   if (!result.allStatus200) process.exitCode = 1;
}

main().then(() => process.exit(), err => {
   // The message only: an error object from the driver may carry query text and bound values.
   console.error(`time-create-invoices failed: ${err && err.message}`);
   process.exit(1);
});
