const { fixture, line } = require('./_fixture');
const { caught } = require('../billingReview/_stubDb');
const audit = require('../../../src/utils/auditContext');
const { applyBillabilityPolicy } = require('../../../src/endpoints/transactions/sharedTransactionFunctions');

describe('transaction billability rules', () => {
   const blocked = () => fixture([['work_description', 2, false]]);
   const fields = () => ({ account_id: line.accountId, customer_id: 6, general_work_description_id: 2,
      customer_job_id: 3, is_transaction_billable: true });
   const act = (role, fn) => audit.storage.run({ request: { user: { access_level: role } } }, fn);
   it('blocks only the selected non-billable job even when the business has no restrictions or default', async () => {
      const db = fixture();
      db._store.customer_jobs.push({ ...db._store.customer_jobs[0], customer_job_id: 7 });
      db._store.customer_jobs[0].is_billable = false;
      for (const entities of [db._store.billing_entities, []]) {
         db._store.billing_entities = entities;
         const row = fields();
         expect(await applyBillabilityPolicy(db, row)).to.deep.equal({
            billableBlockedBy: [{ kind: 'job', id: 3, label: 'Job: Annual is not billable' }]
         });
         expect(row.is_transaction_billable).to.equal(false);
         const siblingJob = { ...fields(), customer_job_id: 7 };
         expect(await applyBillabilityPolicy(db, siblingJob)).to.deep.equal({});
         expect(siblingJob.is_transaction_billable).to.equal(true);
      }
   });

   for (const reason of [undefined, null, '', '   ']) {
      it('returns the blocking reason without an override (' + JSON.stringify(reason) + ')', async () => {
         const row = { ...fields(), billableOverrideReason: reason };
         const result = await act('Manager', () => applyBillabilityPolicy(blocked(), row));
         expect(row.is_transaction_billable).to.equal(false);
         expect(row).not.to.have.property('billableOverrideReason');
         expect(result.billableBlockedBy).to.deep.equal([{ kind: 'work_description', id: 2, label: 'Consulting' }]);
      });
   }
   for (const role of ['Admin', 'Super Admin']) {
      it('keeps the line billable and sets both audit reason settings for ' + role, async () => {
         const row = fields(), db = blocked(), calls = [];
         db.raw = async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; };
         await act(role, () => applyBillabilityPolicy(db, row, '  Approved exception  '));
         expect(row.is_transaction_billable).to.equal(true);
         expect(calls.some(c => c.sql.includes("set_config('app.audit_reason'") &&
            c.sql.includes("set_config('ds2.reason'") && c.bindings.every(v => v === 'Approved exception'))).to.equal(true);
      });
   }
   it('refuses a non-admin override', async () => {
      const err = await caught(act('Manager', () => applyBillabilityPolicy(blocked(), fields(), 'Needed')));
      expect(err).to.include({ statusCode: 403, message: 'Only an admin can bill a non-billable work type.' });
   });
   it('validates a nonblank admin reason before writing', async () => {
      for (const reason of ['a'.repeat(501), 'abc\0def']) {
         const err = await caught(act('Admin', () => applyBillabilityPolicy(blocked(), fields(), reason)));
         expect(err.statusCode).to.equal(400);
      }
   });
   it('leaves ordinary billable work unchanged when there is no rule', async () => {
      const row = fields();
      expect(await applyBillabilityPolicy(fixture(), row)).to.deep.equal({});
      expect(row.is_transaction_billable).to.equal(true);
   });
   it('never promotes an unbillable request or a nonbillable customer', async () => {
      const db = fixture([['work_description', 2, true]]);
      const row = fields();
      row.is_transaction_billable = false;
      await applyBillabilityPolicy(db, row);
      expect(row.is_transaction_billable).to.equal(false);
      db._store.customers[0].is_billable = false;
      row.is_transaction_billable = true;
      await act('Admin', () => applyBillabilityPolicy(db, row, 'Approved'));
      expect(row.is_transaction_billable).to.equal(false);
   });
});
