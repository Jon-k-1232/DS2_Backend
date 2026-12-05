const { processEntry } = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
const trackerJudge = require('../../../src/endpoints/timesheets/tracker-judge');
const jobs = require('../../../src/endpoints/job/tracker-jobs');
const transactions = require('../../../src/endpoints/transactions/sharedTransactionFunctions');
const judge = require('../../../src/ai_integrations/judge');

describe('tracker judge posting boundary', () => {
   require('../../utils/trackerAiEnv').enableStubbedTrackerAi();
   const comprehend = require('../../../src/utils/comprehend');
   beforeEach(() => comprehend._setClientForTest({ send: async () => ({ Entities: [] }) }));
   afterEach(() => comprehend._setClientForTest(null));
   const originals = [trackerJudge.preview, jobs.jobForPosting, transactions.addNewTransaction];
   afterEach(() => { [trackerJudge.preview, jobs.jobForPosting, transactions.addNewTransaction] = originals; });

   async function run(mode, verdict, { changed = false, billable = true, billableBlockedBy, manual = false, autonomous = false, entryFields = {}, picks = {}, jobsForCustomer, workLabel = 'Accounting' } = {}) {
      let calls = 0, posts = 0, inTransaction = false;
      const entry = { company_name: 'Fixture Firm', account_id: 1, timesheet_entry_id: 2, user_id: 3, matched_user_id: 3, duration: 6, billing_entity_id: 4, ...entryFields };
      const entity = { billing_entity_id: 4, name: 'Firm', active: true };
      let payload, suggestion, held, postedLine;
      function db(table) {
         const q = {
            whereRaw: () => q,
            distinct: async () => [], where: () => q,
            select: (...cols) => cols.includes('display_name') ? (table === 'users' ? [{ display_name: 'Katherine Velloran' }] : []) : q, first: async () => table.endsWith('billing_entities') ? entity :
               table === 'users' ? { user_id: 3, billing_rate: 100 } : entry,
            forUpdate: () => q, whereNotNull: () => q, groupBy: () => q, count: async () => [],
            update: patch => {
               if (patch.ai_payload) payload = JSON.parse(patch.ai_payload);
               if (patch.hold_reason) held = patch.hold_reason;
               return { returning: async () => [entry] };
            },
            insert: row => { if (table === 'ai_call_log') return { returning: async () => [1] }; suggestion = JSON.parse(row.ai_payload); return q; },
            onConflict: () => q, merge: async () => {}
         };
         return q;
      }
      db.raw = (sql, args) => sql.includes('ds2_effective_entity') ? { rows: [{ assigned: 4, matches: [4] }] } : args[0];
      db.transaction = async fn => {
         inTransaction = true;
         const before = posts;
         try { return await fn(db); } catch (err) { posts = before; throw err; } finally { inTransaction = false; }
      };
      const basis = { customer_job_id: 7, job_type_id: 8, is_transaction_billable: true };
      trackerJudge.preview = async (handle, opts) => {
         expect(inTransaction).to.equal(false);
         const result = await judge.review({ input: { history: [] }, models: opts.models, bedrockInvoker: opts.bedrockInvoker,
            redact: async text => ({ redacted: text }) });
         return { judge: result, judge_basis: basis };
      };
      jobs.jobForPosting = async (trx, args, check) => {
         if (check) check({ jobId: changed ? 77 : 7, typeId: 8 });
         return args.pick?.jobId || 7;
      };
      transactions.addNewTransaction = async (trx, line) => { postedLine = line; posts++; return { is_transaction_billable: billable, billableBlockedBy }; };
      const patterns = { jobs: jobsForCustomer || [{ customer_job_id: 7 }], counts: [], workDescToBillableMap: new Map(), fewShots: [] };
      const catalogs = { customers: [{ customer_id: 5, display_name: 'Fixture Firm', is_business: true }], employees: [{ user_id: 3 }], patternsCache: new Map([[5, patterns]]),
         refData: { general_work_descriptions: [{ id: 6, label: workLabel }] } };
      const result = await processEntry({ db, entry, accountId: 1, userId: 3, catalogs,
         overrides: autonomous ? null : { customer_id: 5, general_work_description_id: 6, ...(manual ? { customer_job_id: 7 } : {}), ...picks },
         config: judge.settings({ TIME_TRACKER_JUDGE: mode }), bedrockInvoker: async () => {
            expect(inTransaction).to.equal(false);
            calls++;
            if (verdict === 'error') throw new Error('timeout');
            return { json: { ...judge.unsure('Review'), verdict }, cost: null };
         } });
      return { calls, posts, postedLine, payload, suggestion, held, result };
   }
   it('picks the tax-year job and saves the date from the same corrected date', async () => {
      const jobsForCustomer = [2024, 2025].map(year => ({ customer_job_id: year, job_description: year + ' Tax Return' }));
      const result = await run('off', 'agree', { entryFields: { date: '2025-04-01', category: 'Tax Return' },
         picks: { transaction_date: '2026-04-01' }, jobsForCustomer });
      expect(result.postedLine).to.include({ transactionDate: '2026-04-01', customerJobID: 2025 });
   });

   for (const [mode, verdict, posts, reason, calls] of [
      [undefined, 'disagree', 1, null, 0], ['shadow', 'disagree', 1, null, 1], ['shadow', 'error', 1, null, 2],
      ['enforce', 'agree', 1, null, 1], ['enforce', 'disagree', 0, 'judge_disagreed', 1],
      ['enforce', 'unsure', 0, 'judge_disagreed', 1], ['enforce', 'error', 0, 'judge_unavailable', 2]
   ]) it([mode || 'off', verdict].join(' '), async () => {
      const r = await run(mode, verdict);
      expect(r).to.include({ posts, calls });
      expect(r.result.reason).to.equal(reason);
      expect(r.result.decision).to.equal(reason ? 'hold' : 'auto_insert');
      if (mode) {
         expect(r.payload.judge).to.deep.equal(r.suggestion.judge);
         if (verdict === 'error') expect(r.payload.judge.error).to.equal('timeout');
      } else expect(r.suggestion).not.to.have.property('judge');
   });
   it('returns the reason when auto-posting saves time on a non-billable job', async () => {
      const reasons = [{ kind: 'job', id: 7, label: 'Job: Annual is not billable' }];
      const r = await run('off', 'agree', { billable: false, billableBlockedBy: reasons });
      expect(r.result.decision).to.equal('auto_insert');
      expect(r.result.billableBlockedBy).to.deep.equal(reasons);
   });

   it('judge preview redacts and guards against names outside the tracker row', async () => {
      const comprehend = require('../../../src/utils/comprehend');
      const db = table => {
         const q = {
            where: () => q, whereNull: () => q, select: () => q, distinct: () => [],
            join: () => q, leftJoin: () => q, groupBy: () => q, count: () => q, orderBy: () => q, limit: () => [],
            first: async () => table.startsWith('public.customer_jobs')
               ? { customer_job_id: 7, job_type_id: 8, is_job_complete: false } : undefined,
            then: (ok, fail) => Promise.resolve(table === 'users' ? [{ display_name: 'Katherine Velloran' }] : []).then(ok, fail)
         };
         return q;
      };
      db.raw = () => null;
      const calls = [];
      comprehend._setClientForTest({ send: async () => ({ Entities: [] }) });
      try {
         await trackerJudge.preview(db, {
            jobArgs: { accountId: 1, customerId: 5, entry: { notes: 'Reviewed with Katherine' }, pick: { jobId: 7 } },
            models: judge.settings().models, customerMatch: {}, billability: {}, bedrockInvoker: async request => {
               calls.push(request);
               return { status: 'pii_blocked' };
            }
         });
         expect(calls).to.have.length(1);
         expect(calls[0].knownNames).to.include('Katherine');
         expect(calls[0].messages[0].content[0].text).to.contain('Reviewed with [REDACTED_NAME]');
      } finally { comprehend._setClientForTest(null); }
   });

   it('categorization blocks a reference label containing an unrelated staff first name', async () => {
      const bedrock = require('../../../src/ai_integrations/bedrock');
      let sends = 0;
      bedrock._setClientsForTest({ bedrockClient: { send: async () => { sends++; } } });
      try {
         const r = await run('off', 'agree', { autonomous: true, workLabel: 'Katherine reconciliation' });
         expect(r.result.reason).to.equal('bedrock_error');
         expect(r.result.suggestionError).to.contain('pii_blocked');
         expect(sends).to.equal(0);
      } finally { bedrock._setClientsForTest(); }
   });

   it('emits one committed autonomous outcome and the final judge verdict in each mode', async () => {
      const bedrock = require('../../../src/ai_integrations/bedrock');
      const write = process.stdout.write, flag = process.env.METRICS_EMF;
      process.env.METRICS_EMF = 'on';
      const events = [];
      process.stdout.write = function (chunk, ...args) {
         if (String(chunk).startsWith('{"_aws"')) { events.push(JSON.parse(chunk)); return true; }
         return write.call(this, chunk, ...args);
      };
      const text = '{"suggested_general_work_description_id":6,"category_confidence":1}';
      const body = Buffer.from(JSON.stringify({ content: [{ type: 'text', text }] }));
      // Answers both request paths: Converse reads output, InvokeModel reads body.
      const reply = { body, output: { message: { content: [{ text }] } } };
      bedrock._setClientsForTest({ bedrockClient: { send: async () => reply }, s3Client: { send: async () => {} } });
      try {
         for (const [mode, decision, metric] of [['shadow','auto_insert','ai.autoPosted'],['enforce','hold','ai.held']]) {
            events.length = 0;
            const r = await run(mode, 'disagree', { autonomous: true });
            expect(r.result.decision).to.equal(decision);
            expect(r.payload.judge.mode).to.equal(mode);
            expect(events.filter(e => e[metric] === 1)).to.have.length(1);
            if (decision === 'hold') expect(events.find(e => e[metric]).reason).to.equal('judge_disagreed');
            const judged = events.filter(e => e['judge.verdict'] === 1);
            expect(judged).to.have.length(1);
            expect(judged[0]).to.include({ verdict: 'disagree', mode });
         }
      } finally {
         process.stdout.write = write;
         bedrock._setClientsForTest();
         if (flag === undefined) delete process.env.METRICS_EMF;
         else process.env.METRICS_EMF = flag;
      }
   });

   it('holds a changed job before posting', async () => {
      const r = await run('enforce', 'agree', { changed: true });
      expect(r).to.include({ posts: 0, held: 'judge_unavailable' });
      expect(r.payload.judge.error).to.equal('basis_changed');
   });
   it('rolls back if the applied billability policy changed', async () => {
      const r = await run('enforce', 'agree', { billable: false });
      expect(r).to.include({ posts: 0, held: 'judge_unavailable' });
      expect(r.payload.judge.error).to.equal('basis_changed');
   });
   it('skips judging a reviewer-selected client, job and work type', async () => {
      const r = await run('enforce', 'disagree', { manual: true });
      expect(r).to.include({ posts: 1, calls: 0 });
   });
});
