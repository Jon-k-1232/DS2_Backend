'use strict';
const { A2Scenario, ACCOUNT, JOB_TYPE, expect } = require('./_a2-fixture');
const { fixtureMaintenance } = require('./_sent-fixture');
const { threeViews, business } = require('./_a2-views');

// a2b-D1: the engine only prices unbilled work whose job is visible in the selected business and has a job type
// (invoice-service.js:318-323, through billing_scope.customer_jobs); the audit prices every unbilled billable row
// that has any customer_job_id (account-audit-logic.js:909-917). Historical rows can have a job in another
// business (030.entity_safeguards.sql refuses new ones, so the fixture moves the job with the guarded bypass).
// customer_jobs.job_type_id is NOT NULL (schema-snapshot-2026-09-22.sql:550), so the "no job type" variant cannot exist.
// The pricing rule is explicit: work on a job that another business owns is NOT priced for the line's business
// (explain-queries.js:55-63, job_visible === false), and the operator is told to move the work to an allowed job
// (explain-logic.js:147-150). So the expected result is not "$100 is billable": it is that Engine and Audit apply the
// same rule. Before the move the $100 is priced by both (control); after it, the transaction still holds $100 unbilled,
// both next-statement views show $0 for the line's business and for the other business, and every billed balance is $0.
// Today the audit still prices it $100 (account-audit-logic.js:909-917), so the two views disagree.
// Account 9001 only.
describe('A2 a2b-D1 unbilled work on a job that belongs to another business', function () {
   this.timeout(180000);
   let s, e, b, c, job, work;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      b = await business(s, 'AUDD', 'A2 D1 Other Business');
      c = await s.customer('A2 D1 cross-business job');
      job = await s.job(c, JOB_TYPE);
      work = await s.work(c, job, 100, { entityId: e });
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D1 $100 of unbilled work moved onto a job of another business is priced $0 by both Engine and Audit, stays $100 in the ledger row, and nothing is billed', async () => {
      const control = await threeViews(s, e, c);
      expect(control.engine.next, 'control: engine prices the work while the job is in the same business').to.equal(100);
      expect(control.audit.next, 'control: audit prices the work').to.equal(100);

      await fixtureMaintenance(s.db, ACCOUNT, t => t('customer_jobs').where({ account_id: ACCOUNT, customer_job_id: job.customer_job_id }).update({ billing_entity_id: b }));
      const row = await s.db('customer_transactions').where({ account_id: ACCOUNT, transaction_id: work.transaction_id }).first();
      expect(row.customer_invoice_id, 'precondition: unbilled').to.equal(null);
      expect(row.is_transaction_billable, 'precondition: billable').to.equal(true);
      expect(Number(row.total_transaction), 'precondition: $100').to.equal(100);
      expect(row.billing_entity_id, 'precondition: the work belongs to the default business').to.equal(e);
      expect(row.customer_job_id, 'precondition: on the moved job').to.equal(job.customer_job_id);
      expect((await s.db('customer_jobs').where({ account_id: ACCOUNT, customer_job_id: job.customer_job_id }).first()).billing_entity_id, 'precondition: job moved').to.equal(b);

      const v = await threeViews(s, e, c);
      const message = `views for the business the work belongs to: ${JSON.stringify(v)}`;
      expect(v.ar.error, `AR must not fail (${message})`).to.equal(undefined);
      expect([v.engine.next, v.audit.next], `next statement of the line's business, Engine / Audit (${message})`).to.deep.equal([0, 0]);
      expect([v.engine.billed, v.audit.billed, v.ar.total], `billed before issuance, Engine / Audit / AR (${message})`).to.deep.equal([0, 0, 0]);

      // The other business owns the job but not the work, so it prices nothing for this client either.
      const other = await threeViews(s, b, c);
      const otherMessage = `views for the other business: ${JSON.stringify(other)}`;
      expect(other.ar.error, `AR must not fail (${otherMessage})`).to.equal(undefined);
      expect([other.engine.next, other.audit.next], `other business next statement, Engine / Audit (${otherMessage})`).to.deep.equal([0, 0]);
      expect([other.engine.billed, other.audit.billed, other.ar.total], `other business billed (${otherMessage})`).to.deep.equal([0, 0, 0]);
   });
});
