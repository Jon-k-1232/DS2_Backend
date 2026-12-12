const { expect } = require('chai');
const pg = require('knex')({ client: 'pg' });
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const root = '../../../src/endpoints/invoice/';
const { workPeriod, restrictWork } = require(root + 'workPeriod');
const { attachLateWork } = require(root + 'lateWork');
const { assertNoOpen } = require(root + 'statementDrafts/guards');
const { buildStampPlan, newInvoiceObject } = require(root + 'invoiceDataInsertions/dataInsertionOrchestrator');
const { randomUUID } = require('crypto');
const today = '2026-07-30';
const line = (id, date) => ({ account_id: 1, customer_id: 7, customer_job_id: 5, transaction_id: id,
   transaction_date: date, customer_invoice_id: null, is_transaction_billable: true, total_transaction: 20, work_hash: 'original' });
const june = line(1, '2026-06-30'), earlyJuly = line(2, '2026-07-01'), midJuly = line(3, '2026-07-14');

// Load the service with only its external I/O replaced. Restore Node's module cache immediately.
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

function fixture({ finalizeError, afterUpload, needsRecurring } = {}) {
   const db = buildStubDb({ customers: [{ account_id: 1, customer_id: 7 }],
      customer_transactions: [june], statement_drafts: [], financial_requests: [] });
   const work = () => db._store.customer_transactions;
   const issues = [];
   let payment = 'original', transactionDepth = 0;
   const selected = options => work().filter(t => !t.customer_invoice_id && t.transaction_date <= options.workThroughDate &&
      (!options.allowList || options.allowList.transactionIds.includes(t.transaction_id)));
   const service = isolated(root + 'statementDrafts/service', {
      [root + 'billingDate']: { billingDateToday: () => today },
      [root + '../billingEntities/entities-service']: { lockAccount: async () => {} },
      [root + '../billingEntities/entity-context']: { requireEntity: async () => {}, run: (id, fn) => fn(), current: () => 2 },
      [root + '../billingEntities/invoice-entity']: { letterhead: async () => ({ account_id: 1,
         account_company_logo: Buffer.from([137,80,78,71]), entity_letterhead: { is_default: true } }) },
      [root + '../account/account-service']: { getAccount: async () => [{}] },
      [root + '../timesheets/internal-customers']: { loadInternalCustomerIds: async () => new Set() },
      [root + '../recurringCustomer/recurring-billing']: { assertReady: async (trx, a, period, message) => {
         if (needsRecurring) throw Object.assign(new Error(message), { statusCode: 409 });
      } },
      [root + 'invoice-service']: { getParentsOnDate: async () => [],
         getLedgerFingerprint: async (trx, a, ids, period) => ({ 7: payment + '/0/0/' + selected(period).map(t => t.work_hash).join(',') }) },
      [root + 'createInvoice/createInvoiceQueries']: { fetchStatementInputs: async (trx, map, a, options) => ({ lastWorkThrough: {}, invoiceQueryData: {
         lastInvoiceDateByCustomerID: {}, workThroughDate: options.workThroughDate, customerInformation: { 7: { customer_info_id: 8, account_id: 1, display_name: 'Fixture' } },
         customerTransactions: { 7: selected(options) }, customerPayments: {}, customerRetainers: {}, customerWriteOffs: {}, customerOutstandingInvoices: {}
      } }) },
      [root + '../../utils/createAndSavePDFs']: { createPDFInvoices: async () => { expect(transactionDepth).to.equal(0); return []; } },
      [root + 'invoiceDataInsertions/dataInsertionOrchestrator']: { prepareInsertion: async (details, head, files, actor, options) => {
         expect(transactionDepth).to.equal(0);
         if (afterUpload) afterUpload(db);
         return async trx => {
            expect(trx.isTransaction).to.equal(true);
            const plan = buildStampPlan(details[0]);
            expect(plan.transactionIDs).to.deep.equal(options.period.allowList.transactionIds);
            await trx('customer_transactions').whereIn('transaction_id', plan.transactionIDs).update({ customer_invoice_id: 100 });
            if (finalizeError) throw new Error(finalizeError);
            issues.push(plan);
            return [{ customer_invoice_id: 100 }];
         };
      } }
   });
   // Supply the PostgreSQL defaults and the single clock query used by send.
   const transaction = db.transaction;
   const decorate = trx => {
      const raw = trx.raw;
      trx.raw = (sql, ...args) => sql.startsWith('SELECT now()::') ? { rows: [{ ts: today }] } : raw(sql, ...args);
      trx.transaction = fn => transaction(sp => fn(decorate(sp)));
      return trx;
   };
   db.transaction = fn => transaction(async trx => {
      transactionDepth++;
      try { return await fn(decorate(trx)); } finally { transactionDepth--; }
   });
   const prepare = async () => {
      const result = await service.create(db, 1, 9, { entityId: 2, customerIds: [7], workThroughDate: '2026-06-30' });
      Object.assign(db._store.statement_drafts[0], { draft_id: 11, status: 'prepared', sent_invoice_id: null });
      return result;
   };
   return { db, work, prepare, issues, changePayment: () => { payment = 'edited'; },
      send: (key = randomUUID(), draftIds = [11]) => service.send(db, 1, 9, draftIds, key) };
}

describe('Billing period / approval', () => {
   it('validates date syntax, leap days and the billing-day upper bound', () => {
      for (const invalid of [null, '', '2026-7-1', '2026-02-29', '2026-08-01', true])
         expect(() => workPeriod(invalid, today)).to.throw(/workThroughDate/);
      expect(workPeriod('2024-02-29', today).workThroughDate).to.equal('2024-02-29');
   });
   it('keeps due fees on the billing day, including when the work cutoff is earlier', () => {
      const compiled = value => {
         const qb = pg('customer_transactions as t');
         restrictWork(qb, pg, 't', workPeriod(value, today));
         return qb.toSQL();
      };
      expect(compiled(undefined).bindings).to.deep.equal([today]);
      expect(compiled(today)).to.include({ sql: compiled(undefined).sql });
      expect(compiled(today).bindings).to.deep.equal([today]);
      const earlier = compiled('2026-06-30');
      expect(earlier.sql).to.include('or exists').and.not.include('period_end');
      expect(earlier.bindings).to.deep.equal([today, '2026-06-30']);
   });
   it('counts pricing work in one grouped eligibility read without requiring labels or a client-owned job', async () => {
      const db = require('knex')({ client: 'pg' }), queries = [];
      db.client.runner = q => ({ run: async () => { queries.push(q.toSQL()); return []; } });
      await require(root + 'invoiceEligibility/invoiceEligibility').findCustomersNeedingInvoices(db, 9001, today);
      const reads = queries.filter(q => q.sql.includes('from "customer_transactions" left join'));
      expect(reads).to.have.length(1);
      const [{ sql, bindings }] = reads;
      expect(sql).to.include('left join "customer_jobs"').and.include('left join "customer_job_types"')
         .and.include('"customer_transactions"."customer_invoice_id" is null')
         .and.include('count(*) as "transaction_count"').and.include('group by "customer_transactions"."customer_id"');
      expect(sql).not.to.include('"customer_jobs"."customer_id"');
      expect(sql).not.to.match(/"(users|customer_general_work_descriptions)"/);
      expect(bindings).to.include('skipped').and.include(today);
   });
   const periodDb = () => buildStubDb({ customer_transactions: [june, earlyJuly, midJuly] });
   const selected = (db, date) => {
      const query = db('customer_transactions').whereNull('customer_invoice_id');
      restrictWork(query, db, 'customer_transactions', { workThroughDate: date });
      return query;
   };
   it('leaves later work unbilled and selects it next time', async () => {
      const db = periodDb();
      expect((await selected(db, '2026-06-30')).map(t => t.transaction_id)).to.deep.equal([1]);
      await selected(db, '2026-06-30').update({ customer_invoice_id: 1 });
      expect((await selected(db, today)).map(t => t.transaction_id)).to.deep.equal([2, 3]);
   });
   it('includes the July 1–14 gap; the work-through date is stored as end_date and start_date keeps its meaning', async () => {
      const db = periodDb();
      await db('customer_transactions').where({ transaction_id: 1 }).update({ customer_invoice_id: 1 });
      expect((await selected(db, today)).map(t => t.transaction_date)).to.deep.equal(['2026-07-01','2026-07-14']);
      const parent = { customer_id: 7, dueDate: today, invoiceTotal: 40, lastWorkThrough: '2026-06-30', workThroughDate: today };
      // start_date also bounds the statement's payment/retainer listing, so it never moves.
      expect(newInvoiceObject(parent, {}, 9, today)).to.include({ start_date: today, end_date: today });
      expect(newInvoiceObject({ ...parent, workThroughDate: '2026-06-20' }, {}, 9, today)).to.include({ start_date: today, end_date: '2026-06-20' });
   });
   it('returns late work counts, amounts, dates and the strict 60-day alert in one business-scoped query', async () => {
      let calls = 0;
      const db = { raw: async (sql, args) => {
         calls++;
         expect(sql.trimStart()).to.match(/^SELECT\b/i);
         for (const filter of ['count(t.transaction_id)', 'sum(t.total_transaction)', 'min(t.transaction_date)',
            't.customer_invoice_id IS NULL', 't.is_transaction_billable', 't.transaction_date <= p.end_date',
            't.billing_entity_id IS NOT DISTINCT FROM k.entity_id']) expect(sql).to.include(filter);
         expect(JSON.parse(args[0])).to.have.length(2);
         return { rows: [{ customer_id: 7, entity_id: 2, last_through: '2026-06-30', count: 2, amount: '41.25', oldest: '2026-05-30', draft_id: 11 },
            { customer_id: 7, entity_id: 3, count: 1, amount: '2', oldest: '2026-05-31', draft_id: null }] };
      } };
      const [a, b] = await attachLateWork(db, 1, [2,3].map(e => ({ customer_id: 7, billing_entity_id: e, lastWorkThrough: '2026-06-30' })), today);
      expect(calls).to.equal(1);
      expect(a).to.include({ lastWorkThrough: '2026-06-30', lateCount: 2, lateAmount: 41.25, lateOldestDate: '2026-05-30', lateAlert: true, openDraftId: 11 });
      expect(b).to.include({ lateCount: 1, lateAlert: false, openDraftId: null });
   });
   it('applies frozen transaction and occurrence ids to the SQL work selection, including empty lists', () => {
      const compile = (transactionIds, occurrenceIds) => {
         const qb = pg('customer_transactions as t');
         restrictWork(qb, pg, 't', { workThroughDate: today, allowList: { transactionIds, occurrenceIds } });
         return qb.toSQL();
      };
      const q = compile([1], [15]);
      expect(q.sql).to.include('"t"."transaction_id" in (?)').and.include('"o"."occurrence_id" not in (?)');
      expect(q.bindings).to.deep.equal([today, 1, 15]);
      expect(compile([], []).sql).to.include('1 = ?');
   });
   it('freezes a draft and sends only original work, replaying the same Idempotency-Key once', async () => {
      const f = fixture();
      await f.prepare();
      f.work().push(line(99, june.transaction_date));
      const key = randomUUID(), sent = await f.send(key);
      expect(sent.status).to.equal(200);
      expect(await f.send(key)).to.deep.equal(sent);
      expect(f.issues).to.have.length(1);
      expect(f.work().map(t => t.customer_invoice_id)).to.deep.equal([100, null]);
   });
   for (const edit of ['line edited', 'line billed', 'line deleted', 'payment edited']) {
      it('refuses the draft with changed items and no issuance for ' + edit, async () => {
         const f = fixture();
         await f.prepare();
         if (edit === 'line edited') f.work()[0].work_hash = 'edited';
         if (edit === 'line billed') f.work()[0].customer_invoice_id = 10;
         if (edit === 'line deleted') f.work().pop();
         if (edit === 'payment edited') f.changePayment();
         const response = await f.send();
         expect(response.status).to.equal(409);
         const changed = response.drafts[0].changed;
         expect(changed.some(x => edit === 'payment edited' ? x.category === 'payments' : x.transactionId === 1)).to.equal(true);
         expect(f.issues).to.be.empty;
         expect(f.db._store.statement_drafts[0].status).to.equal('prepared');
      });
   }
   it('allows one open draft per client and business, and refuses an empty selection of work', async () => {
      const f = fixture();
      await f.prepare();
      expect(await caught(f.prepare())).to.include({ statusCode: 409 });
      expect(f.db._store.statement_drafts).to.have.length(1);
      const empty = fixture();
      empty.work().pop();
      expect(await caught(empty.prepare())).to.include({ statusCode: 409 });
      expect(empty.db._store.statement_drafts).to.be.empty;
   });
   it('refuses a mismatched frozen stamp plan before artifact storage', async () => {
      const persist = require(root + 'invoiceDataInsertions/dataInsertionOrchestrator');
      const err = await caught(persist(null, [{ customer_id: 7, invoiceTotal: 20,
         transactions: { allTransactionRecords: [june] } }], { account_id: 1 }, [], 9,
         { period: { allowList: { transactionIds: [2], occurrenceIds: [] } } }));
      expect(err).to.include({ statusCode: 409, message: 'Frozen transaction selection changed.' });
   });
   it('refuses a missing frozen occurrence before marking any occurrence issued', async () => {
      const { markIssued } = require(root + '../recurringCustomer/recurring-billing');
      const db = buildStubDb({ recurring_charge_occurrences: [{ transaction_id: 1, occurrence_id: 12, state: 'generated' }] });
      const err = await caught(markIssued(db, [1], 99, [12, 13]));
      expect(err).to.include({ statusCode: 409, message: 'Frozen recurring selection changed.' });
      expect(db._store.recurring_charge_occurrences[0].state).to.equal('generated');
   });
   it('restricts only the work fingerprint by date and frozen membership', async () => {
      const db = require('knex')({ client: 'pg' }), queries = [];
      db.client.runner = q => ({ run: async () => { queries.push(q.toSQL()); return []; } });
      await require(root + 'invoice-service').getLedgerFingerprint(db, 1, [7], {
         ...workPeriod(june.transaction_date, today), allowList: { transactionIds: [1], occurrenceIds: [12] }
      });
      expect(queries).to.have.length(1);
      const [query] = queries;
      const parts = query.sql.split(/ union all /i);
      expect(parts).to.have.length(12);
      for (const part of parts) expect(part).to.include('md5(string_agg(to_jsonb(ledger)::text').and.include('ORDER BY "ledger"');
      const work = parts.find(part => part.includes('from "customer_transactions" as "ledger"'));
      expect(work).to.include('"ledger"."customer_invoice_id" is null').and.include('to_jsonb(o)')
         .and.include('"ledger"."transaction_id" in (?)').and.include('"o"."occurrence_id" not in (?)');
      expect(query.bindings).to.deep.equal([1, 7, today, june.transaction_date, 1, 12]);
      expect(parts.filter(part => part !== work).every(part => !part.includes('transaction_date'))).to.equal(true);
   });
   it('keeps the persisted fingerprint positions for unordered and missing customer/table pairs', async () => {
      const db = require('knex')({ client: 'pg' });
      db.client.runner = () => ({ run: async () => [
         { customer_id: 7, position: 11, fp: '1:last' }, { customer_id: 7, position: 0, fp: '2:first' }
      ] });
      const result = await require(root + 'invoice-service').getLedgerFingerprint(db, 1, [7, 8, '7']);
      expect(result[7].split('/')).to.deep.equal(['2:first', ...Array(10).fill('0'), '1:last']);
      expect(result[8].split('/')).to.deep.equal(Array(12).fill('0'));
   });
   it('preserves the frozen H10 pricing keys and parent marker projection by default', async () => {
      const db = require('knex')({ client: 'pg' });
      const marker = { customer_id: 7, customer_invoice_id: 4, invoice_number: 'INV-2026-00001', invoice_date: today, created_at: today };
      let markers = 0;
      db.client.runner = q => ({ run: async () => {
         const sql = q.toSQL().sql;
         if (!sql.includes('DISTINCT ON (customer_id) customer_id, customer_invoice_id')) return [];
         expect(sql.split(/ from /i)[0]).to.equal('select DISTINCT ON (customer_id) ' + Object.keys(marker).join(', '));
         markers++;
         return [marker];
      } });
      const data = await require(root + 'createInvoice/createInvoiceQueries').fetchInitialQueryItems(db, { 7: {} }, 1, { billingDate: today });
      expect(Object.keys(data)).to.deep.equal(['customerReceipts', 'customerCorrections', 'customerCreditLots', 'lastInvoiceNumber',
         'billingYear', 'billingEntity', 'lastInvoiceDateByCustomerID', 'lastInvoiceMarkerByCustomerID', 'accountPayToInfo',
         'customerInformation', 'customerTransactions', 'customerPayments', 'customerWriteOffs', 'customerRetainers',
         'customerOutstandingInvoices', 'customerRetainerEvents', 'statementNumbersByCustomerID']);
      expect(markers).to.equal(1);
      expect(data.lastInvoiceMarkerByCustomerID[7]).to.deep.equal(marker);
   });
   it('renders no late section for void/rebill correction lines and keeps the replacement start date', async () => {
      const { addInvoiceDetails } = require(root + 'createInvoice/addDetailToInvoice/addInvoiceDetail');
      const selected = { 7: { customer_id: 7 } };
      const issueDay = require('dayjs')().format('YYYY-MM-DD');
      const query = { customerInformation: selected, lastInvoiceMarkerByCustomerID: { 7: { end_date: issueDay } } };
      const correction = { original_transaction_id: 4, is_transaction_billable: true, total_transaction: 10 };
      const calc = { customer_id: 7, invoiceTotal: 10, lastInvoiceDate: null,
         transactions: { allTransactionRecords: [correction], transactionRecords: [], transactionsTotal: 10 } };
      const head = { account_company_logo: Buffer.from([137,80,78,71]) };
      const [detail] = await addInvoiceDetails([calc], query, selected, head, '', issueDay);
      const sections = [], templates = root + '../../pdfCreator/templateOne/templateFunctions/';
      isolated(templates + 'templateOneTransactions', {
         [templates + 'pdfLayoutHelpers']: { renderTableSection: (doc, d, settings, section) => sections.push(section.title) }
      }).createChargesSection({}, detail, { leftMargin: 0, rightMargin: 0, pageWidth: 800 });
      expect(sections).to.deep.equal(['Professional Services']);
      expect(detail).not.to.have.property('lastWorkThrough');
      expect(newInvoiceObject(detail, {}, 9, issueDay).start_date).to.equal(issueDay);
      calc.transactions.allTransactionRecords = [june, { ...june, transaction_id: null }, { ...june, transaction_date: undefined }];
      const [periodDetail] = await addInvoiceDetails([calc], query, selected, head, '', today, { lastWorkThrough: { 7: today } });
      expect(periodDetail.lateEntries.map(t => t.date)).to.deep.equal([june.transaction_date]);
   });
   it('prepares open-period fees by due date even when the work cutoff is last month', async () => {
      const db = require('knex')({ client: 'pg' });
      const plan = { recurring_customer_id: 1, first_automated_period: '2026-07-01', start_date: '2026-07-01',
         bill_on_date: 15, subscription_frequency: 'monthly', is_recurring_customer_active: true, review_status: 'ready' };
      db.client.runner = q => ({ run: async () => q.toSQL().sql.includes('from "public"."recurring_customers"') ? [plan] : [] });
      const { readDue } = require(root + '../recurringCustomer/recurring-billing');
      const due = await readDue(db, 1, workPeriod('2026-06-30', today));
      expect(due.plans[0].pending).to.deep.equal([{ periodStart: '2026-07-01', periodEnd: '2026-07-31', dueDate: '2026-07-15' }]);
   });
   it('sends remaining drafts after a refusal and replays both outcomes', async () => {
      const f = fixture();
      await f.prepare();
      f.db._store.statement_drafts.push({ ...f.db._store.statement_drafts[0], customer_id: 8, draft_id: 10, status: 'discarded' });
      const key = randomUUID(), result = await f.send(key, [10, 11]);
      expect(result.status).to.equal(200);
      expect(result.drafts.map(d => d.status)).to.deep.equal(['refused', 'sent']);
      expect(await f.send(key, [10, 11])).to.deep.equal(result);
      expect(f.issues).to.have.length(1);
   });
   it('gives a preparation instruction when a draft has outstanding recurring fees', async () => {
      const f = fixture({ needsRecurring: true });
      const err = await caught(f.prepare());
      expect(err.statusCode).to.equal(409);
      expect(err.message).to.include('Prepare recurring charges first');
      expect(f.db._store.statement_drafts).to.be.empty;
   });
   it('refuses work edited during artifact storage under the commit lock', async () => {
      const f = fixture({ afterUpload: db => { db._store.customer_transactions[0].work_hash = 'edited'; } });
      await f.prepare();
      const result = await f.send();
      expect(result.drafts[0].changed).to.deep.include({ transactionId: 1, change: 'edited' });
      expect(f.issues).to.be.empty;
   });
   for (const message of ['finalized today by another run', 'The ledger changed while the statements were being generated',
      'Invoice numbers were just used by another billing run', 'Transactions changed while the statements were being generated']) {
      it('rolls back only the refused draft for ' + message, async () => {
         const f = fixture({ finalizeError: message });
         await f.prepare();
         f.db._store.statement_drafts.push({ ...f.db._store.statement_drafts[0], draft_id: 12, status: 'sent', sent_invoice_id: 99 });
         const key = randomUUID(), result = await f.send(key, [11, 12]);
         expect(result.status).to.equal(200);
         expect(result.drafts.map(d => d.status)).to.deep.equal(['refused', 'sent']);
         expect(result.drafts[0].message).to.equal(message);
         expect(f.work()[0].customer_invoice_id).to.equal(null);
         expect(await f.send(key, [12, 11])).to.deep.equal(result);
         expect(await caught(f.send(key))).to.include({ statusCode: 409 });
      });
   }
   it('ordinary finalize refuses an open draft under its commit locks and identifies its customer', async () => {
      const f = fixture();
      await f.prepare();
      await assertNoOpen(f.db, 1, 3, [7]);
      const persist = isolated(root + 'invoiceDataInsertions/dataInsertionOrchestrator', {
         [root + '../../pdfCreator/zipOrchestrator']: { createAndSaveZip: async () => 'fixture.pdf' }
      });
      const error = await caught(persist(f.db, [{ customer_id: 7, invoiceTotal: 20, invoiceNumber: 'INV-2026-00001',
         dueDate: today, customerContactInformation: { customer_info_id: 8, account_id: 1 } }], { account_id: 1 },
         [{ metadata: { customerID: 7, displayName: 'Fixture' } }], 9, { billingDate: today }));
      expect(error).to.include({ statusCode: 409 });
      expect(error.customerIds).to.deep.equal([7]);
      expect(f.db._store.customer_invoices || []).to.be.empty;
   });
});
