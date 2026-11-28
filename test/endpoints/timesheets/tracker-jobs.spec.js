const { expect } = require('chai');
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const { familyKey } = require('../../../src/endpoints/job/tracker-job-patterns');
const { jobForPosting } = require('../../../src/endpoints/job/tracker-jobs');
const { _resolveCustomerJob } = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
const { createJobAndPost } = require('../../../src/endpoints/billingReview/billingReview-service');

const args = { accountId: 9001, customerId: 55, userId: 7,
   entry: { timesheet_entry_id: 42, billing_entity_id: 2, notes: '', date: '2026-04-12' },
   pick: { jobId: null, holdReason: 'no_matching_job' } };
const type = (id, label, owner = null) => ({ account_id: 9001, job_type_id: id,
   job_description: label, is_job_type_active: true, category_entity_id: owner });
const root = (id, label, extra) => ({ ...type(id, label), customer_job_id: id, customer_id: 55,
   parent_job_id: null, is_job_complete: false, ...extra });

// The stub does not implement joins. Seed their projected category owner directly.
function fixture(roots, types, billingEntities = []) {
   const db = buildStubDb({ customers: [{ account_id: 9001, customer_id: 55 }],
      customer_jobs: roots, customer_job_types: types, billing_entities: billingEntities });
   const trx = table => {
      const q = db(table.replace(/^public\./, ''));
      const select = q.select;
      q.select = (...cols) => select(...cols.map(c => c.split(' as ').pop()));
      q.forShare = () => q;
      return q;
   };
   trx.insert = db.insert;
   return { db, trx };
}

describe('tracker job resolution', () => {
   it('normalizes annual and unprefixed return labels', () => {
      expect(['2024 Partnership Tax Return', '2025 Partnership Return', 'Personal Income Tax Return'].map(familyKey))
         .to.deep.equal(['partnership', 'partnership', 'personal']);
   });

   const prior = root(1, '2024 Partnership Tax Return', { is_job_complete: true });
   const current = type(2, '2025 Partnership Return');
   it('creates the previous tax year from completed history and reuses it for a second stale picker', async () => {
      const { trx, db } = fixture([prior], [current, type(3, '2026 Partnership Return')]);
      const id = await jobForPosting(trx, args);
      expect(db._store.customer_jobs[1]).to.include({ customer_job_id: id, parent_job_id: null, job_type_id: 2,
         billing_entity_id: 2, notes: 'Created automatically from tracker row #42', current_job_total: 0 });
      expect(await jobForPosting(trx, { ...args, entry: { ...args.entry, timesheet_entry_id: 43 } })).to.equal(id);
      expect(db._store.customer_jobs).to.have.length(2);
      expect(db._calls.queries.filter(q => q.table === 'customers' && q.forUpdate)).to.have.length(2);
   });

   it('honors the explicit target year on a missing-current-year hold', async () => {
      const { db, trx } = fixture([prior], [current, type(3, '2026 Partnership Return')]);
      await jobForPosting(trx, { ...args, entry: { ...args.entry, notes: '2026 filing' },
         pick: { holdReason: 'missing_current_year_job', holdDetail: { requested_tax_year: '2026', fallback_job_id: 1 } } });
      expect(db._store.customer_jobs[1].job_type_id).to.equal(3);
   });

   for (const [scenario, roots, types, notes, reason] of [
      ['two families', [prior, root(4, '2024 Estate Return')], [current], '', 'no_unique_job_family'],
      ['duplicate target types', [root(1, '2024 Tax Projection')], [type(2, '2025 Tax Projection'), type(3, '2025 Tax Projection')],
         '2025', 'multiple_matching_job_types'],
      ['missing target', [prior], [type(4, 'Advisory'), type(5, 'Bookkeeping'), type(6, 'Planning'), type(7, 'Other'),
         type(8, '2025 Partnership Return', 1)], 'planning', 'no_matching_job_type']
   ]) {
      it('holds with allowed suggestions for ' + scenario, async () => {
         const { db, trx } = fixture(roots, types);
         const error = await caught(jobForPosting(trx, { ...args, entry: { ...args.entry, notes } }));
         expect(error.holdReason).to.equal('no_matching_job');
         expect(error.holdDetail.reason).to.equal(reason);
         expect(error.holdDetail.suggestions.length).to.be.within(1, 3);
         expect(error.holdDetail.suggestions[0]).to.have.all.keys('job_type_id', 'label', 'why');
         if (notes === 'planning') expect(error.holdDetail.suggestions[0].job_type_id).to.equal(6);
         expect(error.holdDetail.suggestions.map(s => s.job_type_id)).not.to.include(8);
         expect(db._store.customer_jobs).to.have.length(roots.length);
      });
   }

   it('keeps the original year hold detail when creation cannot resolve it', async () => {
      const { trx } = fixture([prior], []);
      const holdDetail = { reason: 'no_job_for_year_named_in_notes', year_source: 'notes', requested_tax_year: '2025',
         fallback_job_id: 1, fallback_job_year: '2024' };
      const error = await caught(jobForPosting(trx, { ...args, pick: { holdReason: 'missing_current_year_job', holdDetail } }));
      expect(error.holdReason).to.equal('missing_current_year_job');
      expect(error.holdDetail).to.deep.equal(holdDetail);
   });

   it('filters both ownership columns before using history or note overlap', async () => {
      const patterns = { parentJobs: [root(1, 'Accounting', { category_entity_id: 1 }),
         root(2, 'Accounting', { billing_entity_id: 1 }), root(3, 'Advisory')],
         workDescToJobMap: new Map([[7, { customer_job_id: 1, count: 90 }]]) };
      const pick = await _resolveCustomerJob(null, 9001, 55, { ...args.entry, notes: 'Accounting' }, { patterns, workDescId: 7 });
      // History (job 1) and the overlapping notes never reach the other business's jobs;
      // the one allowed open job is used because there is nothing left to guess between.
      expect(pick).to.deep.equal({ jobId: 3 });
      expect(patterns.parentJobs).to.have.length(3);
   });

   it('checks a reviewer-selected version against its root, including closed roots', async () => {
      const child = root(9, 'version', { parent_job_id: 1 });
      const { trx } = fixture([prior, child], []);
      expect(await jobForPosting(trx, { ...args, overrideId: 9 })).to.equal(1);
      const denied = fixture([{ ...prior, category_entity_id: 1 }, child], []);
      expect((await caught(jobForPosting(denied.trx, { ...args, overrideId: 9 }))).holdDetail.reason).to.equal('invalid_job_override');
   });

   it('preserves the existing trailing-year swap', async () => {
      const patterns = { parentJobs: [root(1, 'Form 1040 2024'), root(2, 'Form 1040 2025')],
         workDescToJobMap: new Map([[7, { customer_job_id: 1, count: 9 }]]) };
      expect(await _resolveCustomerJob(null, 9001, 55, args.entry, { patterns, workDescId: 7 })).to.deep.equal({ jobId: 2 });
   });

   it('never creates a year-specific job for monthly or payroll work', async () => {
      const { db, trx } = fixture([root(1, '2024 Tax Projection', { is_job_complete: true })], [type(2, '2025 Tax Projection')]);
      const err = await caught(jobForPosting(trx, { ...args, entry: { ...args.entry, notes: 'Processed December payroll' } }));
      expect(err.holdReason).to.equal('no_matching_job');
      expect(err.holdDetail.reason).to.equal('monthly_work_needs_monthly_job');
      expect(db._store.customer_jobs).to.have.length(1);
   });

   it('holds instead of creating a second job when the target type exists but is completed', async () => {
      const done2025 = root(2, current.job_description, { is_job_complete: true });
      const { db, trx } = fixture([prior, done2025], [current]);
      const err = await caught(jobForPosting(trx, args));
      expect(err.holdReason).to.equal('no_matching_job');
      expect(err.holdDetail).to.include({ reason: 'completed_job_exists', completed_job_id: 2, requested_tax_year: '2025' });
      expect(db._store.customer_jobs).to.have.length(2);
   });

   describe('business default job type (migration 055)', () => {
      // Business 2 (e.g. Kimmel Financial): the client's only jobs belong to business 1.
      const taxJob = root(1, '2025 Personal Tax Return', { billing_entity_id: 1, category_entity_id: 1 });
      const advisory = type(30, 'Investment Account Review', 2);
      const kfa = (extra = {}) => ({ account_id: 9001, billing_entity_id: 2, active: true, default_job_type_id: 30, ...extra });
      const securities = { ...args, entry: { ...args.entry, notes: 'Securities paperwork for account transfer' } };

      it('creates the default type when the business has no job at all for the client', async () => {
         const { db, trx } = fixture([taxJob], [advisory, type(31, 'Financial Planning', 2)], [kfa()]);
         const id = await jobForPosting(trx, securities);
         expect(db._store.customer_jobs[1]).to.include({ customer_job_id: id, job_type_id: 30, billing_entity_id: 2,
            notes: 'Created automatically from tracker row #42' });
         // The next line for the same client: the resolver picks that job (the only one
         // this business has), so no second job is created.
         const created = root(id, 'Investment Account Review', { job_type_id: 30, billing_entity_id: 2, category_entity_id: 2 });
         const pick = await _resolveCustomerJob(null, 9001, 55, securities.entry, { patterns: { parentJobs: [taxJob, created], workDescToJobMap: new Map() } });
         expect(pick).to.deep.equal({ jobId: id });
         expect(await jobForPosting(trx, { ...securities, pick, entry: { ...securities.entry, timesheet_entry_id: 43 } })).to.equal(id);
         expect(db._store.customer_jobs).to.have.length(2);
      });

      for (const [scenario, roots, types, entities] of [
         ['no default is set', [taxJob], [advisory], [kfa({ default_job_type_id: null })]],
         ['the business is inactive', [taxJob], [advisory], [kfa({ active: false })]],
         ['the default type is inactive', [taxJob], [{ ...advisory, is_job_type_active: false }], [kfa()]],
         ['the default type now belongs to another business', [taxJob], [type(30, 'Investment Account Review', 1)], [kfa()]],
         ['the client already has a (completed) job of this business', [taxJob, root(5, 'Financial Planning', { billing_entity_id: 2, category_entity_id: 2, is_job_complete: true })],
            [advisory, type(31, 'Financial Planning', 2)], [kfa()]]
      ]) {
         it('holds when ' + scenario, async () => {
            const { db, trx } = fixture(roots, types, entities);
            const err = await caught(jobForPosting(trx, securities));
            expect(err.holdReason).to.equal('no_matching_job');
            expect(db._store.customer_jobs).to.have.length(roots.length);
         });
      }
   });

   it('one-click posts to the completed job of the chosen type instead of duplicating it', async () => {
      const done2025 = root(2, current.job_description, { is_job_complete: true });
      const { db, trx } = fixture([prior, done2025], [current]);
      expect(await jobForPosting(trx, { ...args, jobTypeId: 2 })).to.equal(2);
      expect(db._store.customer_jobs).to.have.length(2);
   });

   it('reads the target year from the category as well as the notes', async () => {
      const { db, trx } = fixture([prior], [current, type(3, '2026 Partnership Return')]);
      await jobForPosting(trx, { ...args, entry: { ...args.entry, category: '2026 return prep', notes: '' } });
      expect(db._store.customer_jobs[1].job_type_id).to.equal(3);
   });

   it('refuses a one-click creation over an open job in another business', async () => {
      const { db, trx } = fixture([root(2, current.job_description, { billing_entity_id: 1 })], [current]);
      expect((await caught(jobForPosting(trx, { ...args, jobTypeId: 2 }))).statusCode).to.equal(409);
      expect(db._store.customer_jobs).to.have.length(1);
   });

   it('replays a posted entry only for the original job type', async () => {
      const key = 'c24c6b40-9dab-4cd5-98d9-edd7bbce7f7c';
      const response = { customer_job_id: 10, decision: 'auto_insert' };
      const db = buildStubDb({ 'public.timesheet_entries': [{ account_id: 9001, timesheet_entry_id: 42,
         is_processed: true, is_deleted: false, billing_entity_id: 2 }],
         financial_requests: [{ account_id: 9001, operation: 'tracker_create_and_post/42', idempotency_key: key,
            input_hash: require('crypto').createHash('sha256').update('2').digest('hex'), response }] });
      const run = db.transaction;
      db.transaction = fn => run(trx => {
         trx.raw = async () => ({ rows: [{ assigned: 2, matches: [] }] });
         return fn(trx);
      });
      expect(await createJobAndPost(db, 9001, 42, 2, 7, key)).to.deep.equal(response);
      expect((await caught(createJobAndPost(db, 9001, 42, 3, 7, key))).statusCode).to.equal(409);
      expect(db._store.financial_requests).to.have.length(1);
   });

   it('rejects malformed create-and-post inputs before opening a transaction', async () => {
      for (const [entryId, jobTypeId, key] of [[0, 2], [42, true], [42, -1], [42, 2, 'invalid']]) {
         expect((await caught(createJobAndPost(null, 9001, entryId, jobTypeId, 7, key))).statusCode).to.equal(400);
      }
   });
});
