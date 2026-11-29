'use strict';
const { Scenario, ok, expect } = require('./_scenario');

describe('per-job billability', function () {
   this.timeout(180000);
   const s = new Scenario();
   before(async () => { await s.boot(); });
   after(async () => { await s.close(); });

   it('counts existing work, blocks new time and audits the admin exception', async () => {
      const customer = await s.customer('Scenario Job Billability');
      const root = await s.job(customer);
      expect(root.is_billable).to.equal(true);
      const old = await s.work(customer, root, 20);
      const family = () => s.db('customer_jobs').where({ account_id: 1 })
         .whereRaw('COALESCE(parent_job_id, customer_job_id) = ?', [root.customer_job_id]);
      const version = await family().orderBy('customer_job_id', 'desc').first();
      expect(version.parent_job_id).to.equal(root.customer_job_id);
      const entityId = version.billing_entity_id;
      const second = ok(await s.post('/billing-entities', {
         name: 'Scenario Advisory', legal_name: 'Scenario Advisory', invoice_prefix: 'SADV', reason: 'Shared job test'
      })).entity;
      await s.work(customer, root, 15, { entityId: second.billing_entity_id });
      const job = s.jobBody(customer, root.job_type_id, {
         customerJobID: version.customer_job_id, currentJobTotal: 20, isBillable: false, reason: 'Pro bono engagement'
      });
      const updated = ok(await s.put('/jobs/updateJob/1/1', { entityId, job }));
      expect(updated.changed.jobs[0]).to.include({ is_billable: false, unbilledBillableLineCount: 2 });
      expect(await family().pluck('is_billable')).to.deep.equal([false, false, false]);
      const detail = ok(await s.get(`/jobs/getSingleJob/${root.customer_job_id}/1/1?entityId=${entityId}`));
      expect(detail.activeJobData.activeJobs[0]).to.include({ is_billable: false, unbilledBillableLineCount: 2 });
      const type = await s.db('customer_job_types').where({ account_id: 1, job_type_id: root.job_type_id }).first();
      const label = 'Job: ' + type.job_description + ' is not billable';
      const events = await s.db('audit_events').where({ account_id: 1, entity: 'customer_jobs', reason: job.reason });
      expect(events.filter(e => e.changes.is_billable?.before === true && e.changes.is_billable.after === false)).to.have.length(3);

      const rows = ok(await s.post('/billing-rules/recheck/1/1', { dryRun: true, entityId, reason: 'Review pro bono work' }));
      expect(rows.find(r => r.transactionId === old.transaction_id).reasons).to.include(label);
      const explanation = ok(await s.get(`/account-audit/explain/${customer.id}/1/1?entityId=${entityId}`));
      expect(explanation.issues.find(i => i.code === 'unbilled_not_billable_type').explanation).to.include(label);
      const grid = ok(await s.get(`/invoices/createInvoice/AccountsWithBalance/1/1?entityId=${entityId}`));
      const balances = grid.outstandingBalanceList.activeOutstandingBalancesData.activeOutstandingBalances;
      expect(balances.find(r => r.customer_id === customer.id).checks.codes).to.include('unbilled_not_billable_type');

      const time = s.transaction(customer, root, 10, {
         transactionType: 'Time', minutes: 7, quantity: 0.2, unitCost: 50
      });
      const created = ok(await s.post('/transactions/createTransaction/1/1', { entityId, transaction: time }));
      expect(created.billableBlockedBy).to.deep.equal([{ kind: 'job', id: root.customer_job_id, label }]);
      const saved = created.changed.transactions[0];
      expect(saved.is_transaction_billable).to.equal(false);
      expect(await family().pluck('is_billable')).to.deep.equal([false, false, false, false]);
      const exception = 'Client approved this specific consultation';
      const edited = ok(await s.put('/transactions/updateTransaction/1/2', {
         entityId, billableOverrideReason: exception,
         transaction: { ...time, minutes: null, transactionID: saved.transaction_id }
      }, 'admin'));
      expect(edited.changed.transactions[0].is_transaction_billable).to.equal(true);
      const event = await s.db('audit_events').where({ account_id: 1, entity: 'customer_transactions',
         entity_id: String(saved.transaction_id), actor_user_id: 2, reason: exception }).first();
      expect(event.changes.is_transaction_billable).to.deep.equal({ before: false, after: true });
      const existing = await s.db('customer_transactions').where({ transaction_id: old.transaction_id }).first();
      expect(existing.is_transaction_billable).to.equal(true);
   });

   it('refuses to create a job when the billing entity is inactive', async () => {
      // Seed customer 1 has type 1 only, so type 2 cannot hit the duplicate-job guard.
      const job = s.jobBody({ id: 1 }, 2);
      const type = await s.db('customer_job_types').where({ account_id: 1, job_type_id: job.jobTypeID }).first();
      const category = s.db('customer_job_categories').where({ account_id: 1, customer_job_category_id: type.customer_job_category_id });
      const original = await category.clone().first('billing_entity_id');
      const [entity] = await s.db('billing_entities').insert({
         account_id: 1, name: 'Inactive Entity for Test', legal_name: 'Inactive Entity LLC', invoice_prefix: 'IENT'
      }).returning('billing_entity_id');
      const entityId = entity.billing_entity_id;
      const business = s.db('billing_entities').where({ account_id: 1, billing_entity_id: entityId });
      const jobs = s.db('customer_jobs').where({ account_id: 1, customer_id: job.customerID, job_type_id: job.jobTypeID });
      try {
         await category.clone().update({ billing_entity_id: entityId });
         await business.clone().update({ active: false });
         // The insert trigger takes the job's business from the request context.
         await s.reject(() => s.post('/jobs/createJob/1/1', { entityId, job }), /billing entity is inactive/i);
         const { count } = await jobs.clone().count('* as count').first();
         expect(Number(count)).to.equal(0);
      } finally {
         await business.clone().update({ active: true });
         await jobs.clone().where({ billing_entity_id: entityId }).del();
         await category.clone().update({ billing_entity_id: original.billing_entity_id });
         await business.clone().del();
      }
   });
});
