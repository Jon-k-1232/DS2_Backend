'use strict';
const { randomUUID } = require('crypto');
const knex = require('knex');
const { buildStubDb } = require('../billingReview/_stubDb');
const recurring = require('../../../src/endpoints/recurringCustomer/recurring-billing');
const { findCustomersNeedingInvoices } = require('../../../src/endpoints/invoice/invoiceEligibility/invoiceEligibility');
const { invoiceAnomalyCheck } = require('../../../src/endpoints/billingReview/billingReview-service');

// Compiled SQL only: every query is recorded and answered with `rows`.
const recordingDb = (rows = []) => {
   const db = knex({ client: 'pg' }), queries = [];
   db.client.runner = query => ({ run: async () => { queries.push(query.toSQL()); return rows; } });
   return { db, queries };
};
const SKIPPED = /not exists \(select 1 from "public"\."recurring_charge_occurrences" as "skipped" where "skipped"\."state" = \? and skipped\.transaction_id=customer_transactions\.transaction_id/;

describe('Skipped recurring periods contribute nothing', () => {
   it('skipping recomputes the job total without the skipped fee, keeping ordinary nonbillable work and the stored charge', async () => {
      const line = (id, amount, billable) => ({ account_id: 1, customer_id: 7, customer_job_id: 501, transaction_id: id, total_transaction: amount, is_transaction_billable: billable });
      const db = buildStubDb({
         customers: [{ account_id: 1, customer_id: 7 }],
         customer_jobs: [{ account_id: 1, customer_id: 7, customer_job_id: 501, parent_job_id: null, current_job_total: 225, created_at: '2026-01-01' }],
         customer_transactions: [line(10, 125, true), line(11, 60, true), line(12, 40, false)],
         recurring_charge_occurrences: [{ account_id: 1, customer_id: 7, billing_entity_id: 1, occurrence_id: 5, transaction_id: 10, state: 'generated', version: 1 }]
      });
      // One physical table under both of the names the code uses.
      db._store['public.recurring_charge_occurrences'] = db._store.recurring_charge_occurrences;

      const result = await recurring.changeOccurrence(db, { accountId: 1, actorId: 9, occurrenceId: 5, key: randomUUID(),
         body: { reason: 'No January services', expectedVersion: 1 } }, true);

      expect(result.occurrence.state).to.equal('skipped');
      expect(db._store.customer_jobs).to.have.length(2);
      expect(db._store.customer_jobs[1].current_job_total).to.equal(100);
      expect(db._store.customer_transactions[0]).to.include({ total_transaction: 125, is_transaction_billable: false });
   });

   it('Create invoices eligibility leaves skipped charges out of its unbilled work', async () => {
      const { db, queries } = recordingDb();
      await findCustomersNeedingInvoices(db, 1, '2026-07-30');
      const work = queries.find(q => q.sql.includes('from "customer_transactions" left join'));
      expect(work.sql).to.include('left join "recurring_charge_occurrences" as "occurrence" on "occurrence"."transaction_id" = "customer_transactions"."transaction_id"');
      expect(work.sql).to.include('("occurrence"."occurrence_id" is null or not "occurrence"."state" = ?)');
      expect(work.bindings).to.include('skipped');
   });

   it('the pre-invoice anomaly totals leave skipped charges out of both periods', async () => {
      const { db, queries } = recordingDb([{ sum_current: 0, sum_lookback: 0 }]);
      await invoiceAnomalyCheck(db, 1, { customerId: 7, periodStart: '2026-07-01', periodEnd: '2026-07-31' });
      expect(queries).to.have.length(2);
      for (const query of queries) expect(query.sql).to.match(SKIPPED);
   });
});

describe('Recurring preparation with a plan that cannot generate', () => {
   const plan = (id, extra = {}) => ({ recurring_customer_id: id, account_id: 1, customer_id: 7, billing_entity_id: 1, job_id: null,
      description: `Plan ${id}`, subscription_frequency: 'monthly', bill_on_date: 1, recurring_bill_amount: '125.00', start_date: '2026-01-01',
      end_date: null, anchor_start_date: '2026-01-01', first_automated_period: '2026-01-01', cutover_date: null, version: 1,
      created_by_user_id: 9, review_status: 'ready', is_recurring_customer_active: true, entity_active: true, is_customer_active: true, ...extra });
   const job = extra => ({ account_id: 1, customer_id: 7, customer_job_id: 501, billing_entity_id: 1, is_job_complete: false, ...extra });
   const fixture = (middle, jobs) => buildStubDb({
      customers: [{ account_id: 1, customer_id: 7 }, { account_id: 1, customer_id: 8 }],
      'public.recurring_customers': [plan(1), plan(2, middle), plan(3, { customer_id: 8 })],
      'public.customer_jobs': jobs
   });
   const prepare = db => recurring.prepare(db, { accountId: 1, actorId: 9, key: randomUUID(), body: { billingDate: '2026-01-31' } });
   // RecurringCharges renders one notice for each plan matching this predicate.
   const noticeIds = result => result.plans.filter(p => p.remaining > 0 || p.review_status !== 'ready' || p.blockedReason || p.excludedPeriods.length)
      .map(p => p.recurring_customer_id);

   it('keeps cutover history in plan detail without a Create invoices notice once current fees are prepared', async () => {
      const db = fixture({ start_date: '2023-01-01', anchor_start_date: '2023-01-01', cutover_date: '2026-01-01' }, []);
      const result = await prepare(db);
      expect(noticeIds(result)).to.deep.equal([]);
      expect(result.plans.find(p => p.recurring_customer_id === 2).occurrences).to.have.length(1);
      expect(noticeIds(await prepare(db))).to.deep.equal([]);
      const detail = await recurring.detail(db, { accountId: 1, planId: 2, query: { billingDate: '2026-01-31' } });
      expect(detail.plan.excludedPeriods).to.have.length(36);
   });

   it('shows a notice while a period is still due after preparation', async () => {
      const db = fixture({ start_date: '2025-01-01', anchor_start_date: '2025-01-01', first_automated_period: '2025-01-01' }, []);
      const result = await prepare(db);
      expect(result.remaining).to.equal(1);
      expect(noticeIds(result)).to.deep.equal([2]);
   });

   it('shows a notice for a legacy plan needing review even with no due periods', async () => {
      const result = await prepare(fixture({ review_status: 'needs_review' }, []));
      expect(result.remaining).to.equal(0);
      expect(noticeIds(result)).to.deep.equal([2]);
   });

   for (const [name, middle, jobs, why] of [
      ['a closed job', { job_id: 501 }, [job({ is_job_complete: true })], /job is closed/],
      ['a missing job', { job_id: 501 }, [], /job is missing/],
      ['another business\'s job', { job_id: 501 }, [job({ billing_entity_id: 2 })], /job belongs to another business/],
      ['an inactive client', { is_customer_active: false }, [], /Client is inactive/]
   ]) {
      it(`skips only the plan with ${name}, names it, and prepares every other plan once`, async () => {
         // readDue derives blockedReason from the joined client/business flags.
         const db = fixture(middle, jobs);
         const result = await prepare(db);

         expect(result.generated).to.equal(2);
         expect(result.generatedPeriods.map(p => p.planId)).to.deep.equal([1, 3]);
         expect(result.skippedPlans).to.have.length(1);
         expect(result.skippedPlans[0].planId).to.equal(2);
         expect(result.skippedPlans[0].reason).to.match(why);
         expect(noticeIds(result)).to.deep.equal([2]);
         expect(result.skippedPlans[0].notice).to.equal(`Recurring plan 2 was skipped: ${result.skippedPlans[0].reason}`);
         expect(result).to.include({ remaining: 1, catchUpRequired: true });
         expect(db._store.customer_transactions).to.have.length(2);

         const again = await prepare(db);
         expect(again.generated).to.equal(0);
         expect(again.skippedPlans.map(p => p.planId)).to.deep.equal([2]);
         expect(db._store.recurring_charge_occurrences).to.have.length(2);
      });
   }

   it('reports no skipped plans when every due plan can generate', async () => {
      const result = await prepare(fixture({}, []));
      expect(result.generated).to.equal(3);
      expect(result.skippedPlans).to.deep.equal([]);
   });
});
