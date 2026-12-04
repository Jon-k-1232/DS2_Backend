'use strict';
const { expect } = require('chai');
const knex = require('knex');
const scope = require('../../../src/endpoints/billingEntities/entity-context');
const service = require('../../../src/endpoints/invoice/invoice-service');
const { fetchInitialQueryItems } = require('../../../src/endpoints/invoice/createInvoice/createInvoiceQueries');
const { calculateInvoices } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');

const lastDate = '2025-08-01';
const period = { billingDate: '2025-09-01', workThroughDate: '2025-08-15' };
const selection = { 7: { customer_id: 7 }, 8: { customer_id: 8 } };
const parent = (id, date, balance) => ({ customer_id: 7, customer_invoice_id: id, parent_invoice_id: null,
   invoice_number: 'INV-' + id, invoice_date: date, created_at: date, remaining_balance_on_invoice: balance });
const parents = [parent(30, lastDate, '40.00'), parent(20, lastDate, '90.00'), parent(10, '2025-06-01', '900.00')];
const child = (p, id, balance) => ({ ...p, parent_invoice_id: p.customer_invoice_id, customer_invoice_id: id,
   created_at: '2025-08-02', remaining_balance_on_invoice: balance });
const children = [child(parents[1], 22, '35.00'), child(parents[1], 21, '50.00'), child(parents[2], 11, '800.00')];

// Model pg's left-to-right SELECT projection, including a job owned by another client
// and a recurring charge with no job. Missing columns in grid mode stay missing.
function transactions(sql) {
   const work = { customer_id: 7, customer_job_id: 5, detailed_work_description: null, total_transaction: '20.00',
      retainer_id: 6, is_transaction_billable: true, transaction_id: 45 };
   return [work, { ...work, customer_id: 8, customer_job_id: null, detailed_work_description: 'Monthly',
      total_transaction: '12.50', retainer_id: null, transaction_id: 46 }].map(t => {
      const tables = {
         customer_jobs: { customer_id: t.customer_job_id && 99, customer_job_id: t.customer_job_id },
         customer_job_types: { job_description: t.customer_job_id && 'Accounts' },
         customer_transactions: t,
         occurrence: { occurrence_id: t.customer_job_id ? null : 50 }
      };
      const row = {};
      for (const item of sql.slice('select '.length, sql.indexOf(' from ')).replace(/"/g, '').split(', ')) {
         const [source, alias] = item.split(' as ');
         const [table, field] = source.split('.');
         if (field === '*') Object.assign(row, tables[table]);
         else row[alias || field] = tables[table][field];
      }
      return row;
   });
}

// Compile the real readers with knex. Its runner returns fixture rows without opening a connection.
function database(invoiceParents = parents, invoiceChildren = children) {
   const db = knex({ client: 'pg' }), queries = [];
   db.client.runner = builder => ({ run: async () => {
      const { sql, bindings, method } = builder.toSQL();
      queries.push({ sql, bindings });
      if (sql.includes('AS cutoff')) return { rows: [{ cutoff: '2025-09-01T01:00:00.000000Z' }] };
      if (sql.includes('AS last_through, count(t.transaction_id)')) return {
         rows: JSON.parse(bindings[0]).map(key => ({ ...key, count: 0, amount: 0, oldest: null, last_through: null, draft_id: 9 }))
      };
      if (method === 'raw') return { rows: [] }; // pre-bill lines and statements
      if (sql.includes('from "public"."billing_entities"')) return { billing_entity_id: 3, invoice_prefix: 'ABC', is_default: true };
      if (sql.includes('from "billing_entity_invoice_sequences"')) return { last_number: 5 };
      if (sql.includes('max("invoice_date")')) return [{ customer_id: 7, last_invoice_date: lastDate }];
      if (sql.startsWith('select DISTINCT ON (customer_id)')) return [parents[0]];
      if (sql.startsWith('select "invoice_number"')) return { invoice_number: 'ABC-2025-00005' };
      if (sql.includes('from "customer_invoices" where "account_id" = ?') && sql.includes('order by "created_at" desc')) {
         const rows = sql.includes('"parent_invoice_id" in') ? invoiceChildren.filter(c => bindings.includes(c.parent_invoice_id)) : invoiceParents;
         if (sql.startsWith('select *')) return rows;
         const fields = sql.slice('select '.length, sql.indexOf(' from ')).replace(/"/g, '').split(', ');
         return rows.map(row => Object.fromEntries(fields.filter(f => Object.hasOwn(row, f)).map(f => [f, row[f]])));
      }
      if (sql.includes('from "customer_transactions" left join "customer_jobs"')) return transactions(sql);
      if (sql.startsWith('with "linked_charges"')) return [{ customer_id: 7, form_of_payment: 'Retainer', payment_amount: '-2.00' }];
      if (sql.includes('from "customer_writeoffs"')) return [{ customer_id: 7, customer_job_id: 5, writeoff_amount: '-3.00' }];
      if (sql.includes('from "client_credit_lots"')) return [
         { customer_id: 7, credit_id: 1, amount: '10.00', kind: 'held_receipt' },
         { customer_id: 7, credit_id: 2, amount: '20.00', kind: 'held_receipt', origin_receipt_id: 40 }
      ];
      if (sql.includes('from "public"."receipt_events"')) return [{ receipt_id: 40, kind: 'exception_flagged' }];
      if (sql.includes('from "accounts"')) return [{ account_name: 'Mailing' }];
      return [];
   } });
   return { db, queries };
}

const gridFields = ({ customer_id, heldCreditAvailable, heldCreditApplied, preCreditInvoiceTotal, invoiceTotal }) =>
   ({ customer_id, heldCreditAvailable, heldCreditApplied, preCreditInvoiceTotal, invoiceTotal });

// Capture the real route with a fixed eligible list and billing date. Only the
// baseline overrides the route's choice of loading mode. Invoke it without HTTP.
function gridHandler(fullInputs) {
   const root = '../../../src/endpoints/invoice/';
   const route = require.resolve(root + 'invoice-router');
   require(route); // Warm dependencies so only the router captures the substitutes.
   const cached = require.cache[route];
   const eligibility = require(root + 'invoiceEligibility/invoiceEligibility');
   const pricing = require(root + 'createInvoice/createInvoiceQueries');
   const clock = require(root + 'billingDate');
   const originalList = eligibility.findCustomersNeedingInvoices, originalDate = clock.billingDateToday;
   try {
      eligibility.findCustomersNeedingInvoices = async () => (scope.current() ? [3] : [null, 3]).flatMap(billing_entity_id =>
         Object.values(selection).map(row => ({ ...row, billing_entity_id })));
      clock.billingDateToday = () => period.billingDate;
      if (fullInputs) pricing.fetchInitialQueryItems = (db, map, account, opts) =>
         fetchInitialQueryItems(db, map, account, { ...opts, gridOnly: false });
      delete require.cache[route];
      return require(route).stack.find(l => l.route?.path === '/createInvoice/AccountsWithBalance/:accountID/:invoiceID').route.stack[0].handle;
   } finally {
      eligibility.findCustomersNeedingInvoices = originalList;
      pricing.fetchInitialQueryItems = fetchInitialQueryItems;
      clock.billingDateToday = originalDate;
      require.cache[route] = cached;
   }
}

describe('Create invoices grid inputs', () => {
   for (const entity of [null, 3]) {
      it('matches full pricing and prunes only absorbed chains for entity ' + entity, () => scope.run(entity, async () => {
         async function load(options) {
            const { db, queries } = database();
            const data = await fetchInitialQueryItems(db, selection, 1, { ...period, ...options });
            const invoices = calculateInvoices(Object.values(selection), data);
            return { queries, data, invoices, fields: invoices.map(gridFields) };
         }
         const full = await load({}), grid = await load({ gridOnly: true });
         expect(JSON.stringify(grid.fields)).to.equal(JSON.stringify(full.fields));
         const held = entity ? 10 : 0;
         expect(grid.fields).to.deep.equal([
            { customer_id: 7, heldCreditAvailable: held, heldCreditApplied: held, preCreditInvoiceTotal: 90, invoiceTotal: 90 - held },
            { customer_id: 8, heldCreditAvailable: 0, heldCreditApplied: 0, preCreditInvoiceTotal: 12.5, invoiceTotal: 12.5 }
         ]);
         expect(grid.data.customerOutstandingInvoices).to.deep.equal(full.data.customerOutstandingInvoices);
         expect(grid.invoices[0].outstandingInvoices.outstandingInvoiceRecords.map(i => i.customer_invoice_id)).to.deep.equal([30, 22]);
         expect(grid.invoices[0].transactionRetainerPayments.transactionRetainerPaymentTotal).to.equal(-20);
         expect(grid.invoices[1].transactions.transactionRecords[0].jobDescription).to.equal('Monthly');
         expect(grid.data.customerTransactions[8][0]).not.to.have.property('transaction_id');
         expect(full.data.customerTransactions[8][0]).to.have.property('transaction_id', 46);

         // The child snapshots are read in the caller's account only (account 1 binds first).
         const snapshots = run => run.queries.find(q => q.sql.includes('where "account_id" = ? and "parent_invoice_id" in'));
         expect(snapshots(full).bindings).to.deep.equal([1, 30, 20, 10]);
         expect(snapshots(grid).bindings).to.deep.equal([1, 30, 20]);
         for (const run of [full, grid]) {
            expect(snapshots(run).sql).to.include('order by "created_at" desc, "customer_invoice_id" desc');
         }
         const details = ['accounts', 'customers', 'retainer_events'];
         if (entity) details.push('credit_memos', 'credit_memo_reversals', 'invoice_voids', 'client_refunds', 'payment_receipts');
         for (const table of details) {
            const read = q => q.sql.includes('from "' + table + '"');
            expect(full.queries.some(read), table).to.equal(true);
            expect(grid.queries.some(read), table).to.equal(false);
         }
         expect(full.queries.length - grid.queries.length).to.equal(details.length);
      }));
   }

   it('serializes the same full and deferred grid bodies with and without a selected business', async () => {
      const baseline = gridHandler(true), optimized = gridHandler(false);
      for (const entity of [null, 3]) for (const checks of ['full', 'deferred']) {
         async function run(handler) {
            const { db, queries } = database();
            const req = { app: { get: () => db }, params: { accountID: '1' }, query: { workThroughDate: period.workThroughDate, checks } };
            const res = { set() {}, send(body) { this.body = body; } };
            await scope.run(entity, () => handler(req, res));
            expect(res.body.status).to.equal(200);
            const rows = res.body.outstandingBalanceList.activeOutstandingBalancesData.activeOutstandingBalances;
            expect(rows).to.have.length(entity ? 2 : 4);
            expect(rows[0].checks).to.deep.equal({ codes: ['open_draft'], count: 1, status: checks === 'full' ? 'ok' : 'pending' });
            return { bytes: JSON.stringify(res.body), reads: queries.length };
         }
         const full = await run(baseline), grid = await run(optimized);
         expect(grid.bytes).to.equal(full.bytes);
         expect(full.reads - grid.reads).to.equal(entity ? 8 : 11);
      }
   });

   it('keeps ungated parents and preserves the empty customer bucket when every parent rolls forward', async () => {
      for (const [dates, ids] of [[{}, [30, 20, 10]], [{ 7: '2025-09-01' }, []]]) {
         const full = database(), grid = database();
         const baseline = await service.getOutstandingInvoices(full.db, 1, [7], dates);
         const result = await service.getOutstandingInvoices(grid.db, 1, [7], dates, { gridOnly: true });
         expect(result).to.deep.equal(baseline);
         expect(result[7]).to.have.length(ids.length ? 6 : 0);
         expect(grid.queries.slice(1).map(q => q.bindings)).to.deep.equal(ids.length ? [[1, ...ids]] : []);
      }
   });

   it('returns byte-identical grid JSON for an absorbed parent and a reopened credit chain', async () => {
      const history = parents.map(p => ({ ...p, due_date: '2025-10-01',
         notes: p.customer_invoice_id === 30 ? '[absorbed_by:INV-10@2025-08-01]' : null }));
      const reopened = children.map(c => c.customer_invoice_id === 22 ? { ...c, remaining_balance_on_invoice: '-35.00' } : c);
      const render = async fullInputs => {
         const handler = gridHandler(fullInputs);
         const { db, queries } = database(history, reopened);
         const req = { app: { get: () => db }, signal: new AbortController().signal,
            params: { accountID: '1' }, query: { checks: 'deferred', workThroughDate: period.workThroughDate } };
         const res = { set() {}, send(body) { this.body = body; } };
         await scope.run(3, () => handler(req, res));
         const rows = res.body.outstandingBalanceList.activeOutstandingBalancesData.grid.rows;
         expect(rows.map(r => [r.customer_id, r.invoice_total])).to.deep.equal([[7, -20], [8, 12.5]]);
         const chainReads = queries.filter(q => q.sql.includes('from "customer_invoices" where "account_id" = ?') && q.sql.includes('order by "created_at" desc'));
         expect(chainReads).to.have.length(2);
         for (const q of chainReads) expect(q.sql.startsWith('select *')).to.equal(fullInputs);
         return JSON.stringify(res.body);
      };
      expect(await render(false)).to.equal(await render(true));
   });
});
