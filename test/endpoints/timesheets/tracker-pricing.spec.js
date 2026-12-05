const { buildStubDb } = require('../billingReview/_stubDb');
const { processEntry } = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
const router = require('../../../src/endpoints/timesheets/timesheets-router');

const accountId = 9001;
const entry = { account_id: accountId, timesheet_entry_id: 42, billing_entity_id: null, entity: 'Advisory', employee_name: 'Staff',
   matched_user_id: 7, duration: 7, date: '2026-04-12', is_processed: false, is_deleted: false };
const employee = { account_id: accountId, user_id: 7, display_name: 'Staff', billing_rate: 137.50 };
const client = { account_id: accountId, customer_id: 55, display_name: 'Client' };

function fixture() {
   const db = buildStubDb({
      billing_entities: [
         { account_id: accountId, billing_entity_id: 1, active: true, is_default: true, billing_increment_minutes: 6 },
         { account_id: accountId, billing_entity_id: 2, active: true, bill_unlisted_work: true, billing_increment_minutes: 5 }
      ],
      users: [employee], customers: [client], timesheet_entries: [entry],
      customer_jobs: [{ account_id: accountId, customer_id: 55, customer_job_id: 3, billing_entity_id: 2, job_type_id: 8 }],
      customer_general_work_descriptions: [{ account_id: accountId, general_work_description_id: 4 }],
      customer_transactions: []
   }, (sql, bindings) => {
      if (sql.includes('ds2_entity_match')) {
         expect(bindings.slice(0, 5)).to.deep.equal([accountId, 42, null, accountId, 'Advisory']);
         return { rows: [{ assigned: null, entity: null, matches: [2], staff_id: 7 }] };
      }
   });
   for (const name of ['billing_entities', 'customer_jobs', 'timesheet_entries', 'customer_transactions']) {
      db._store['public.' + name] = db._store[name];
   }
   const transaction = db.transaction;
   db.transaction = run => transaction(trx => {
      const query = table => {
         const q = trx(table);
         q.forShare = () => q;
         // Both paths start with a fresh tracker, so its suggestion upsert is an insert.
         if (table === 'ai_time_tracker_transaction_suggestions') {
            const insert = q.insert;
            q.insert = row => ({ onConflict: () => ({ merge: () => insert(row) }) });
         }
         return q;
      };
      return run(Object.assign(query, trx));
   });
   return db;
}

function expectPosted(db) {
   expect(db._store.customer_transactions).to.have.length(1);
   expect(db._store.customer_transactions[0]).to.include({
      billing_entity_id: 2, source_timesheet_entry_id: 42, quantity: 0.1667, unit_cost: 137.50, total_transaction: 22.92
   });
}

function postTracker(db, patch = {}) {
   const route = router.stack.find(layer => layer.route?.path.startsWith('/moveToTransactions/')).route;
   const request = { app: { get: () => db }, user: { access_level: 'Manager', user_id: 7 }, params: { accountID: accountId },
      body: { entry: { timesheetEntryID: 42, customerID: 55, customerJobID: 3, loggedForUserID: 7,
         selectedGeneralWorkDescriptionID: 4, transactionType: 'Time', transactionDate: entry.date, quantity: 0.2, totalTransaction: 27.50, ...patch } } };
   return new Promise((resolve, reject) => {
      const res = { status(code) { this.code = code; return this; }, json(body) { resolve({ code: this.code, body }); } };
      route.stack[1].handle(request, res, reject);
   });
}

describe('tracker posting uses the resolved business increment', () => {
   it('auto-inserts seven minutes at five-minute increments', async () => {
      const db = fixture();
      const result = await processEntry({ db, accountId, userId: 7, entry,
         catalogs: { employees: [employee], customers: [client], refData: { general_work_descriptions: [{ id: 4, label: 'Work' }] } },
         overrides: { customer_id: 55, customer_job_id: 3, general_work_description_id: 4 }, config: { mode: 'off' } });
      expect(result.decision).to.equal('auto_insert');
      expectPosted(db);
   });

   it('rejects workers holding an earlier revision and posts a fresh retry to the saved client', async () => {
      const db = fixture();
      const service = require('../../../src/endpoints/billingReview/billingReview-service');
      const orchestrator = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
      const oldClient = { ...client, customer_id: 66 };
      db._store.customers.push(oldClient);
      const oldPicks = { customer_id: 66, customer_job_id: 3, general_work_description_id: 4 };
      const saved = db._store.timesheet_entries[0];
      Object.assign(saved, { suggested_customer_id: 66, ai_payload: { review: { revision: 1, overrides: oldPicks } } });
      const stale = structuredClone(saved);
      const catalogs = { employees: [employee], customers: [client, oldClient], refData: { general_work_descriptions: [{ id: 4 }] } };
      const run = (snapshot, options) => processEntry({ db, accountId, userId: 7, entry: snapshot, catalogs, config: { mode: 'off' }, ...options });
      const original = orchestrator.processEntries;
      orchestrator.processEntries = async () => {
         // This hook runs after the reset commits and before the reviewer's own pass.
         expect(saved.suggested_customer_id).to.equal(55);
         expect(saved.ai_payload.review.revision).to.equal(2);
         expect((await run(stale)).decision).to.equal('skip');
         expect((await run(stale, { catalogs: { ...catalogs, account: { ai_daily_cost_cap_usd: 1 } }, costSoFarUsd: 1 })).decision).to.equal('skip');
         expect(db._store.customer_transactions).to.be.empty;
         const posted = await run(await db('timesheet_entries').where({ timesheet_entry_id: 42 }).first());
         return { autoInserted: 1, held: 0, perEntry: [posted] };
      };
      try {
         const result = await service.reprocessHeldEntryWithOverrides(db, accountId, 42, { ...oldPicks, customer_id: 55 }, 7);
         expect(result.decision).to.equal('auto_insert');
         expectPosted(db);
         expect(db._store.customer_transactions[0].customer_id).to.equal(55);
      } finally { orchestrator.processEntries = original; }
   });

   it('recomputes a manual tracker post from the claimed duration and business', async () => {
      const db = fixture();
      const result = await postTracker(db);
      expect(result.code, result.body.message).to.equal(200);
      expectPosted(db);
   });

   it('rejects malformed selected jobs and totals before posting work', async () => {
      for (const patch of [{ selectedJobID: 'abc' }, { selectedJobID: 2.5 }, { totalTransaction: -1 }, { totalTransaction: 'abc' }]) {
         const db = fixture();
         const result = await postTracker(db, patch);
         expect(result.code).to.equal(400);
         expect(result.body.message).to.match(/job ID|transaction total/i);
         expect(db._store.timesheet_entries[0].is_processed).to.equal(false);
         expect(db._store.customer_transactions).to.be.empty;
      }
   });

   it('returns 404 and rolls back the claim for missing and other-account clients', async () => {
      for (const customerID of [66, 99]) {
         const db = fixture();
         db._store.customers.push({ account_id: accountId + 1, customer_id: 66 });
         const result = await postTracker(db, { customerID });
         expect(result.code, result.body.message).to.equal(404);
         expect(result.body.message).to.match(/client not found/i);
         expect(db._store.timesheet_entries[0].is_processed).to.equal(false);
         expect(db._store.customer_transactions).to.be.empty;
      }
   });
});
