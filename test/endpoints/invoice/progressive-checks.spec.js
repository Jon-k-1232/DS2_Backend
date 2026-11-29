'use strict';
// Create invoices, progressive loading (Trello #56): GET AccountsWithBalance?checks=deferred answers the grid without
// the pre-bill checks phase, and GET /createInvoice/preBillChecks answers the checks the full route would have put on
// those rows. Both routes run on the SAME stubs below: eligibility, late work and the engine are substituted at the
// router's requires; the pre-bill LOAD (explain-queries.loadPreBillRows) is replaced by fixture lines, and the real
// explain-service.preBillChecks + explain-logic detectors run on them. Dummy data, stub database.
const express = require('express');
const request = require('supertest');
const { buildStubDb } = require('../billingReview/_stubDb');
const queries = require('../../../src/endpoints/accountAudit/explain/explain-queries');
const { parseCheckRows, MAX_CHECK_ROWS } = require('../../../src/endpoints/invoice/createInvoice/gridChecks');
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
dayjs.extend(require('dayjs/plugin/timezone'));

const root = '../../../src/endpoints/invoice/';
// The router's clock: the REAL billingDateToday (firm time zone) applied to an instant the test controls.
const realBillingDate = require(root + 'billingDate');
const MIDNIGHT = dayjs.tz('2026-11-29 00:00', realBillingDate.BILLING_TIMEZONE); // billing midnight, 28th -> 29th
const TODAY = '2026-11-29';
let now;
// Load every dependency of the router once, so the substitutes below reach ONLY the router's own requires.
require(root + 'invoice-router');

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
function serve(router, routePath, db) {
   const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods.get);
   expect(layer, `GET ${routePath} is registered`).to.not.equal(undefined);
   const handler = layer.route.stack[layer.route.stack.length - 1].handle;
   const app = express();
   app.set('db', db);
   app.get(routePath, (req, res, next) => { req.user = { user_id: 3, account_id: 9001, access_level: 'admin' }; next(); }, handler);
   return app;
}
const quiet = async fn => {
   const warn = console.warn, error = console.error;
   console.warn = () => {}; console.error = () => {};
   try { return await fn(); } finally { console.warn = warn; console.error = error; }
};
const clone = v => JSON.parse(JSON.stringify(v));
const key = r => `${r.customer_id}:${r.billing_entity_id ?? ''}`;

const GRID = '/createInvoice/AccountsWithBalance/:accountID/:invoiceID';
const CHECKS = '/createInvoice/preBillChecks/:accountID/:userID';

// Eligibility rows (what findCustomersNeedingInvoices lists), then what attachLateWork adds to each.
const ELIGIBLE = [
   { customer_id: 7, billing_entity_id: 1, display_name: 'Dummy A', outstanding_invoice_total: 10 },
   { customer_id: 8, billing_entity_id: 1, display_name: 'Dummy B', outstanding_invoice_total: 20 },
   { customer_id: 9, billing_entity_id: 2, display_name: 'Dummy C', outstanding_invoice_total: 30 }
];
const LATE = {
   '7:1': { lastWorkThrough: '2026-10-31', lateCount: 2, lateAmount: 80, lateOldestDate: '2026-10-02', lateAlert: false, openDraftId: 12 },
   '8:1': { lastWorkThrough: '2026-10-31', lateCount: 0, lateAmount: 0, lateOldestDate: null, lateAlert: false, openDraftId: null },
   '9:2': { lastWorkThrough: null, lateCount: 0, lateAmount: 0, lateOldestDate: null, lateAlert: false, openDraftId: null }
};
// Unbilled lines the detectors read. 7:1: a late line (before its work-through date) and a line the rules call not
// billable. 8:1: a line whose notes name another tax year than its job. 9:2: clean.
const line = over => ({ customer_invoice_id: null, is_transaction_billable: true, total_transaction: 40, transaction_date: '2026-11-10',
   rule_reasons: [], tracker_reasons: [], customer_job_id: null, job_entity_id: null, category_entity_id: null, job_label: null, notes: '', ...over });
const LINES = [
   line({ transaction_id: 1, customer_id: 7, entity_id: 1, transaction_date: '2026-10-15' }),
   line({ transaction_id: 2, customer_id: 7, entity_id: 1, rule_reasons: ['Admin time is not billable'] }),
   line({ transaction_id: 3, customer_id: 8, entity_id: 1, customer_job_id: 5, job_entity_id: 1, job_label: '2024 Individual Return', notes: 'Prepared the 2025 return' }),
   line({ transaction_id: 4, customer_id: 9, entity_id: 2 })
];

describe('Create invoices: progressive loading (deferred grid checks + preBillChecks route)', () => {
   const originalLoad = queries.loadPreBillRows;
   let loads, lateCalls, failLoad;
   beforeEach(() => {
      loads = []; lateCalls = []; failLoad = false;
      now = MIDNIGHT.add(12, 'hour'); // noon of TODAY in the billing time zone
      // The set-based pre-bill load, from the fixture: lines of the listed customers, nothing else.
      queries.loadPreBillRows = async (db, accountId, rows, { period }) => {
         loads.push({ accountId: String(accountId), keys: rows.map(key), period });
         if (failLoad) throw new Error('detector query failed');
         const ids = new Set(rows.map(r => Number(r.customer_id)));
         return { lines: clone(LINES.filter(l => ids.has(l.customer_id))), statements: [], writeoffs: [] };
      };
   });
   afterEach(() => { queries.loadPreBillRows = originalLoad; });

   const router = () => isolated(root + 'invoice-router', {
      [root + 'billingDate']: { BILLING_TIMEZONE: realBillingDate.BILLING_TIMEZONE, billingDateToday: () => realBillingDate.billingDateToday(now) },
      [root + 'invoiceEligibility/invoiceEligibility']: { findCustomersNeedingInvoices: async () => clone(ELIGIBLE) },
      [root + '../timesheets/internal-customers']: { loadInternalCustomerIds: async () => new Set() },
      // One attachLateWork for both routes: it adds the same columns to whichever rows it is given.
      [root + 'lateWork']: { attachLateWork: async (db, accountId, rows) => { lateCalls.push(rows.map(key)); return rows.map(r => ({ ...r, ...LATE[key(r)] })); } },
      [root + 'createInvoice/createInvoiceQueries']: { fetchInitialQueryItems: async () => ({}) },
      [root + 'createInvoice/invoiceCalculations/calculateInvoices']: { calculateInvoices: rows => rows.map(r => ({ customer_id: r.customer_id, invoiceTotal: 100,
         heldCreditAvailable: 0, heldCreditApplied: 0, preCreditInvoiceTotal: 100 })) }
   });
   const stubDb = () => buildStubDb({
      customers: [7, 8, 9].map(id => ({ customer_id: id, account_id: 9001 })).concat([{ customer_id: 50, account_id: 4242 }]),
      'public.billing_entities': [{ billing_entity_id: 1, account_id: 9001 }, { billing_entity_id: 2, account_id: 9001 }, { billing_entity_id: 3, account_id: 4242 }]
   });
   const getGrid = (query = '') => quiet(() => request(serve(router(), GRID, stubDb())).get(`/createInvoice/AccountsWithBalance/9001/3${query}`));
   const getChecks = (query, db = stubDb()) => quiet(() => request(serve(router(), CHECKS, db)).get(`/createInvoice/preBillChecks/9001/3${query}`));
   // The frontend contract: echo the grid response's X-Billing-Date as ?billingDate=.
   const dated = (query, date = TODAY) => `${query}${query.includes('?') ? '&' : '?'}billingDate=${date}`;
   const dataOf = res => res.body.outstandingBalanceList.activeOutstandingBalancesData;
   const checksByKey = rows => Object.fromEntries(rows.map(r => [key(r), r.checks]));
   const withoutChecks = body => {
      const copy = clone(body), data = dataOf({ body: copy });
      for (const r of [...data.activeOutstandingBalances, ...data.grid.rows]) delete r.checks;
      return copy;
   };

   describe('(a) AccountsWithBalance?checks=deferred', () => {
      it('equals the full response in every byte except each row\'s checks, which are pending with the codes the row proves', async () => {
         const full = await getGrid();
         const fullLoads = loads.length;
         const deferred = await getGrid('?checks=deferred');
         expect(full.status).to.equal(200);
         expect(deferred.status).to.equal(200);
         expect(withoutChecks(deferred.body)).to.deep.equal(withoutChecks(full.body));
         // Both carry the billing day they were computed for in a header (never in the body).
         expect(full.headers['x-billing-date']).to.equal(TODAY);
         expect(deferred.headers['x-billing-date']).to.equal(TODAY);
         expect(JSON.stringify(deferred.body)).to.not.include(TODAY);
         // Same rows in the same order, same grid columns (the checks column included).
         expect(dataOf(deferred).grid.columns).to.deep.equal(dataOf(full).grid.columns);
         const pending = {
            '7:1': { count: 2, codes: ['open_draft', 'late_work'], status: 'pending' },
            '8:1': { count: 0, codes: [], status: 'pending' },
            '9:2': { count: 0, codes: [], status: 'pending' }
         };
         expect(checksByKey(dataOf(deferred).activeOutstandingBalances)).to.deep.equal(pending);
         expect(checksByKey(dataOf(deferred).grid.rows), 'the grid rows carry the same chip data').to.deep.equal(pending);
         // The full route really ran the detectors (so (b) compares something non-trivial) ...
         expect(checksByKey(dataOf(full).activeOutstandingBalances)).to.deep.equal({
            '7:1': { count: 3, codes: ['unbilled_not_billable_type', 'late_work', 'open_draft'], status: 'ok' },
            '8:1': { count: 1, codes: ['wrong_year_job'], status: 'ok' },
            '9:2': { count: 0, codes: [], status: 'ok' }
         });
         expect(fullLoads, 'full: one set-based load').to.equal(1);
         // ... and the deferred one never started the pre-bill load.
         expect(loads.length - fullLoads, 'deferred: no pre-bill load at all').to.equal(0);
      });

      it('checks=full is the default response; any other value is refused before any read', async () => {
         const full = await getGrid();
         const explicit = await getGrid('?checks=full');
         expect(explicit.body).to.deep.equal(full.body);
         const before = loads.length;
         const bad = await getGrid('?checks=later');
         expect(bad.status).to.equal(400);
         expect(bad.body.status).to.equal(400);
         expect(loads.length).to.equal(before);
      });
   });

   describe('(b) GET /createInvoice/preBillChecks', () => {
      it('answers, per row, exactly the checks object the full grid route produced for it, from the same inputs', async () => {
         const full = await getGrid();
         const gridLoad = loads[0];
         const expected = checksByKey(dataOf(full).activeOutstandingBalances);
         const res = await getChecks(dated('?customerIds=7,8,9&entityIds=1,1,2', full.headers['x-billing-date']));
         expect(res.status).to.equal(200);
         expect(res.body.status).to.equal(200);
         expect(res.headers['x-billing-date']).to.equal(TODAY);
         expect(res.body.checksByRow).to.deep.equal(expected);
         expect(Object.keys(res.body.checksByRow), 'keys in request order').to.deep.equal(['7:1', '8:1', '9:2']);
         // The same load inputs: account, scope sequence, billing period.
         expect(loads[1]).to.deep.equal(gridLoad);
         expect(lateCalls[1]).to.deep.equal(['7:1', '8:1', '9:2']);
      });

      it('ids only (no billingDate): uses the request\'s own billing day and answers the full grid\'s checks', async () => {
         const full = await getGrid();
         const res = await getChecks('?customerIds=7,8,9&entityIds=1,1,2');
         expect(res.status).to.equal(200);
         expect(res.headers['x-billing-date']).to.equal(TODAY);
         expect(res.body.checksByRow).to.deep.equal(checksByKey(dataOf(full).activeOutstandingBalances));
         expect(loads[1]).to.deep.equal(loads[0]);
         expect(loads[1].period.billingDate).to.equal(TODAY);
      });

      it('ids only with the grid\'s workThroughDate: the same period and the same checks as that grid', async () => {
         const full = await getGrid('?workThroughDate=2026-11-20');
         const res = await getChecks('?customerIds=7,8,9&entityIds=1,1,2&workThroughDate=2026-11-20');
         expect(res.status).to.equal(200);
         expect(loads[1]).to.deep.equal(loads[0]);
         expect(res.body.checksByRow).to.deep.equal(checksByKey(dataOf(full).activeOutstandingBalances));
      });

      it('a subset in any order gets the same objects as those rows in the full grid', async () => {
         const expected = checksByKey(dataOf(await getGrid()).activeOutstandingBalances);
         const res = await getChecks(dated('?customerIds=9,7,7&entityIds=2,1,1'));
         expect(res.status).to.equal(200);
         expect(res.body.checksByRow).to.deep.equal({ '9:2': expected['9:2'], '7:1': expected['7:1'] });
         expect(Object.keys(res.body.checksByRow)).to.deep.equal(['9:2', '7:1']);
      });

      it('when the detectors fail, says "unavailable" with the row-proven codes, exactly as the full grid does', async () => {
         failLoad = true;
         const full = await getGrid();
         const res = await getChecks(dated('?customerIds=7,8,9&entityIds=1,1,2'));
         expect(res.status, 'a warning only: still 200').to.equal(200);
         const expected = checksByKey(dataOf(full).activeOutstandingBalances);
         expect(expected['7:1']).to.deep.equal({ count: 2, codes: ['open_draft', 'late_work'], status: 'unavailable' });
         expect(res.body.checksByRow).to.deep.equal(expected);
      });

      it('an explicit workThroughDate: the checks use the grid\'s period (work-through date AND billing date)', async () => {
         const full = await getGrid('?workThroughDate=2026-11-20');
         expect(full.status).to.equal(200);
         const res = await getChecks(dated('?customerIds=7,8,9&entityIds=1,1,2&workThroughDate=2026-11-20', full.headers['x-billing-date']));
         expect(res.status).to.equal(200);
         expect(loads[0].period).to.deep.equal({ workThroughDate: '2026-11-20', billingDate: TODAY });
         expect(loads[1]).to.deep.equal(loads[0]);
         expect(res.body.checksByRow).to.deep.equal(checksByKey(dataOf(full).activeOutstandingBalances));
      });
   });

   describe('the two requests straddle billing midnight', () => {
      for (const [name, wtd] of [['default period', ''], ['explicit workThroughDate', '&workThroughDate=2026-11-20']]) {
         it(`${name}: the checks route refuses the stale grid's billing day (409), reads nothing, and the reloaded grid's day works`, async () => {
            now = MIDNIGHT.subtract(1, 'minute'); // 23:59 on the 28th, firm time
            const grid = await getGrid(`?checks=deferred${wtd}`); // step 1 of the progressive load
            expect(grid.status).to.equal(200);
            expect(grid.headers['x-billing-date']).to.equal('2026-11-28');

            now = MIDNIGHT.add(1, 'minute'); // 00:01 on the 29th: no database change in between
            const loadsBefore = loads.length, lateBefore = lateCalls.length, db = stubDb();
            const stale = await getChecks(dated(`?customerIds=7,8,9&entityIds=1,1,2${wtd}`, grid.headers['x-billing-date']), db);
            expect(stale.status).to.equal(409);
            expect(stale.body).to.include({ status: 409, code: 'BILLING_DATE_CHANGED', billingDate: TODAY });
            expect(stale.headers['x-billing-date']).to.equal(TODAY);
            expect(stale.body.checksByRow, 'no checks for a period the grid did not show').to.equal(undefined);
            expect(db._calls.queries, 'no database read').to.have.length(0);
            expect(loads.length - loadsBefore, 'no pre-bill load').to.equal(0);
            expect(lateCalls.length - lateBefore, 'no late-work read').to.equal(0);

            // The frontend reloads the grid and echoes the new day: same period on both sides again.
            const reloaded = await getGrid(wtd ? `?${wtd.slice(1)}` : '');
            expect(reloaded.headers['x-billing-date']).to.equal(TODAY);
            const fresh = await getChecks(dated(`?customerIds=7,8,9&entityIds=1,1,2${wtd}`, reloaded.headers['x-billing-date']));
            expect(fresh.status).to.equal(200);
            expect(loads[loads.length - 1]).to.deep.equal(loads[loads.length - 2]);
            expect(loads[loads.length - 1].period.billingDate).to.equal(TODAY);
            expect(fresh.body.checksByRow).to.deep.equal(checksByKey(dataOf(reloaded).activeOutstandingBalances));
         });
      }

      it('a billing day ahead of the server\'s is refused the same way', async () => {
         const res = await getChecks(dated('?customerIds=7&entityIds=1', '2026-11-30'));
         expect(res.status).to.equal(409);
         expect(res.body.code).to.equal('BILLING_DATE_CHANGED');
         expect(loads).to.have.length(0);
      });
   });

   describe('(c) bad input', () => {
      // Every case but the billingDate ones carries a valid ?billingDate=, so it fails for the reason it names.
      const cases = {
         'no customerIds': dated('?entityIds=1'),
         'empty customerIds': dated('?customerIds=&entityIds='),
         'no entityIds': dated('?customerIds=7'),
         'lists of different lengths': dated('?customerIds=7,8&entityIds=1'),
         'non-numeric customer id': dated('?customerIds=7,abc&entityIds=1,1'),
         'zero customer id': dated('?customerIds=0&entityIds=1'),
         'negative customer id': dated('?customerIds=-7&entityIds=1'),
         'decimal customer id': dated('?customerIds=7.5&entityIds=1'),
         'out-of-range customer id': dated('?customerIds=99999999999&entityIds=1'),
         'non-numeric entity id': dated('?customerIds=7&entityIds=x'),
         'bad work-through date': dated('?customerIds=7&entityIds=1&workThroughDate=not-a-date'),
         'work-through date after the billing date': dated('?customerIds=7&entityIds=1&workThroughDate=2026-11-30'),
         'empty billingDate': '?customerIds=7&entityIds=1&billingDate=',
         'malformed billingDate': dated('?customerIds=7&entityIds=1', '2026-1-5'),
         'impossible billingDate': dated('?customerIds=7&entityIds=1', '2026-02-30'),
         [`more than ${MAX_CHECK_ROWS} rows`]: dated(`?customerIds=${Array.from({ length: MAX_CHECK_ROWS + 1 }, (_, i) => i + 1).join(',')}&entityIds=${Array(MAX_CHECK_ROWS + 1).fill('1').join(',')}`)
      };
      for (const [name, query] of Object.entries(cases)) {
         it(`400 for ${name}, before the handler's ownership, late-work or detector reads`, async () => {
            const db = stubDb();
            const res = await getChecks(query, db);
            expect(res.status).to.equal(400);
            expect(res.body.status).to.equal(400);
            expect(res.body.message).to.be.a('string');
            expect(db._calls.queries, 'no database read').to.have.length(0);
            expect(loads, 'no pre-bill load').to.have.length(0);
            expect(lateCalls).to.have.length(0);
         });
      }

      it(`accepts exactly ${MAX_CHECK_ROWS} rows (parser)`, () => {
         const ids = Array.from({ length: MAX_CHECK_ROWS }, (_, i) => i + 1);
         expect(parseCheckRows({ customerIds: ids.join(','), entityIds: ids.map(() => '').join(',') })).to.have.length(MAX_CHECK_ROWS);
      });

      it('404 when a customer or business is not in this account, and nothing is checked', async () => {
         for (const query of ['?customerIds=7,50&entityIds=1,1', '?customerIds=7&entityIds=3']) {
            const res = await getChecks(dated(query));
            expect(res.status, query).to.equal(404);
         }
         expect(loads).to.have.length(0);
         expect(lateCalls).to.have.length(0);
      });
   });
});
