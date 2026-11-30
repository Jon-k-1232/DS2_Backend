const { processEntry } = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
const trackerJudge = require('../../../src/endpoints/timesheets/tracker-judge');
const jobs = require('../../../src/endpoints/job/tracker-jobs');
const transactions = require('../../../src/endpoints/transactions/sharedTransactionFunctions');
const judge = require('../../../src/ai_integrations/judge');

describe('tracker judge posting boundary', () => {
   const originals = [trackerJudge.preview, jobs.jobForPosting, transactions.addNewTransaction];
   afterEach(() => { [trackerJudge.preview, jobs.jobForPosting, transactions.addNewTransaction] = originals; });

   async function run(mode, verdict, { changed = false, billable = true, billableBlockedBy, manual = false, autonomous = false } = {}) {
      let calls = 0, posts = 0, inTransaction = false;
      const entry = { company_name: 'Fixture Firm', account_id: 1, timesheet_entry_id: 2, user_id: 3, matched_user_id: 3, duration: 6, billing_entity_id: 4 };
      const entity = { billing_entity_id: 4, name: 'Firm', active: true };
      let payload, suggestion, held;
      function db(table) {
         const q = {
            where: () => q, select: () => q, first: async () => table.endsWith('billing_entities') ? entity :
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
         return 7;
      };
      transactions.addNewTransaction = async () => { posts++; return { is_transaction_billable: billable, billableBlockedBy }; };
      const patterns = { jobs: [{ customer_job_id: 7 }], counts: [], workDescToBillableMap: new Map(), fewShots: [] };
      const catalogs = { customers: [{ customer_id: 5, display_name: 'Fixture Firm', is_business: true }], employees: [{ user_id: 3 }], patternsCache: new Map([[5, patterns]]),
         refData: { general_work_descriptions: [{ id: 6, label: 'Accounting' }] } };
      const result = await processEntry({ db, entry, accountId: 1, userId: 3, catalogs,
         overrides: autonomous ? null : { customer_id: 5, general_work_description_id: 6, ...(manual ? { customer_job_id: 7 } : {}) },
         config: judge.settings({ TIME_TRACKER_JUDGE: mode }), bedrockInvoker: async () => {
            expect(inTransaction).to.equal(false);
            calls++;
            if (verdict === 'error') throw new Error('timeout');
            return { json: { ...judge.unsure('Review'), verdict }, cost: null };
         } });
      return { calls, posts, payload, suggestion, held, result };
   }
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
