const { buildFakeDb } = require('../transactions/_fakeDb');
const jobService = require('../../../src/endpoints/job/job-service');

const jobFamily = (accountId = 1) => [
   { customer_job_id: 501, account_id: accountId, customer_id: 100, parent_job_id: null, current_job_total: 0 },
   { customer_job_id: 502, account_id: accountId, customer_id: 100, parent_job_id: 501, current_job_total: 100 },
   { customer_job_id: 503, account_id: accountId, customer_id: 100, parent_job_id: 501, current_job_total: 250 }
];

describe('job-service.getJobFamilyIds', () => {
   it('resolves the whole family (root + versions) when given the root id', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily() });
      const ids = (await jobService.getJobFamilyIds(db, 501, 1)).sort((a, b) => a - b);
      expect(ids).to.deep.equal([501, 502, 503]);
   });

   it('resolves the same whole family when given a non-root version id', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily() });
      const ids = (await jobService.getJobFamilyIds(db, 503, 1)).sort((a, b) => a - b);
      expect(ids).to.deep.equal([501, 502, 503]);
   });

   it('returns an empty array for a job that does not exist', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily() });
      const ids = await jobService.getJobFamilyIds(db, 999999, 1);
      expect(ids).to.deep.equal([]);
   });

   it('does not pull in another account\'s job even if a family were to share an id space', async () => {
      const db = buildFakeDb({ customer_jobs: [...jobFamily(1), { customer_job_id: 900, account_id: 2, customer_id: 1, parent_job_id: null }] });
      const ids = await jobService.getJobFamilyIds(db, 900, 1); // wrong account for this id
      expect(ids).to.deep.equal([]);
   });
});

describe('job-service.getUnscopedLatestFamilyRow', () => {
   const stamped = () => [
      { ...jobFamily()[0], billing_entity_id: null, created_at: new Date('2020-01-01T00:00:00Z') },
      { ...jobFamily()[1], billing_entity_id: 7, created_at: new Date('2020-01-02T00:00:00Z') },
      { ...jobFamily()[2], billing_entity_id: 8, created_at: new Date('2020-01-03T00:00:00Z') }
   ];

   it('returns the newest row across every business even under a business scope that hides it', async () => {
      const db = buildFakeDb({ customer_jobs: stamped() });
      db.setBillingScope(7);
      expect((await jobService.getLatestJobVersion(db, 501, 1)).customer_job_id, 'scoped current row').to.equal(502);
      expect(await jobService.getUnscopedLatestFamilyRow(db, 501, 1)).to.deep.equal({ customer_job_id: 503, billing_entity_id: 8, stamp_billing_entity_id: 7 });
   });

   it('ignores newer rows of other families and reports no stamp with no business selected', async () => {
      const other = { customer_job_id: 601, account_id: 1, customer_id: 100, parent_job_id: null, billing_entity_id: null, created_at: new Date('2020-02-01T00:00:00Z') };
      const db = buildFakeDb({ customer_jobs: [...stamped(), other] });
      expect(await jobService.getUnscopedLatestFamilyRow(db, 501, 1)).to.deep.equal({ customer_job_id: 503, billing_entity_id: 8, stamp_billing_entity_id: null });
   });

   it('returns undefined for a root that does not exist for this account', async () => {
      const db = buildFakeDb({ customer_jobs: stamped() });
      expect(await jobService.getUnscopedLatestFamilyRow(db, 501, 2)).to.equal(undefined);
   });

   // The family predicate and ordering must stay those of
   // customer_jobs_account_family_idx (migrations/047.bounded_lookup_indexes.sql).
   it('compiles to one query on the COALESCE family expression, ordered newest first', () => {
      const pg = require('knex')({ client: 'pg' }); // compile only
      const { sql, bindings } = jobService.getUnscopedLatestFamilyRow(pg, 501, 1).toSQL();
      expect(sql).to.equal(
         'select "customer_job_id", "billing_entity_id", NULLIF(current_setting(\'app.billing_entity_id\', true), \'\')::integer AS stamp_billing_entity_id ' +
            'from "public"."customer_jobs" where "account_id" = ? and COALESCE(parent_job_id, customer_job_id) = ? ' +
            'order by "created_at" desc, "customer_job_id" desc limit ?'
      );
      expect(bindings).to.deep.equal([1, 501, 1]);
   });
});

describe('job-service.deleteJobFamily', () => {
   it('deletes every row whose id is in the family, scoped to the account', async () => {
      const db = buildFakeDb({ customer_jobs: [...jobFamily(1), { customer_job_id: 900, account_id: 2, customer_id: 1, parent_job_id: null }] });
      const count = await jobService.deleteJobFamily(db, [501, 502, 503], 1);
      expect(count).to.equal(3);
      expect(db._store.customer_jobs).to.have.lengthOf(1);
      expect(db._store.customer_jobs[0].customer_job_id).to.equal(900);
   });

   it('does not delete a matching id that belongs to a different account', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily(1) });
      const count = await jobService.deleteJobFamily(db, [501, 502, 503], 2); // wrong account
      expect(count).to.equal(0);
      expect(db._store.customer_jobs).to.have.lengthOf(3);
   });

   it('is a no-op for an empty id list', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily(1) });
      const count = await jobService.deleteJobFamily(db, [], 1);
      expect(count).to.equal(0);
      expect(db._store.customer_jobs).to.have.lengthOf(3);
   });
});
