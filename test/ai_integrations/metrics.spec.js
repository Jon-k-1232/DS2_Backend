'use strict';

const metrics = require('../../src/utils/metrics');
const bedrock = require('../../src/ai_integrations/bedrock');
const judge = require('../../src/ai_integrations/judge');
const { applyTransactionEdit } = require('../../src/endpoints/billingReview/cascadeEdit');
const { buildStubDb } = require('../endpoints/billingReview/_stubDb');
const { publishDaily } = require('../../src/automations/automationScripts/aiMonitoring');

describe('DS2 AI CloudWatch metrics', () => {
   require('../utils/trackerAiEnv').enableStubbedTrackerAi();
   let lines, write, flag, rawLines;
   beforeEach(() => {
      lines = [];
      rawLines = [];
      flag = process.env.METRICS_EMF;
      process.env.METRICS_EMF = 'on';
      write = process.stdout.write;
      process.stdout.write = function (chunk, ...args) {
         if (String(chunk).startsWith('{"_aws"')) {
            rawLines.push(String(chunk));
            lines.push(JSON.parse(chunk));
            return true;
         }
         return write.call(this, chunk, ...args);
      };
   });
   afterEach(() => {
      process.stdout.write = write;
      if (flag === undefined) delete process.env.METRICS_EMF;
      else process.env.METRICS_EMF = flag;
      bedrock._setClientsForTest();
   });

   it('emits a single valid EMF line with alarm and detail dimensions', () => {
      metrics.emit('judge.verdict', 1, { verdict: 'disagree', mode: 'enforce' });
      expect(lines).to.have.length(1);
      expect(rawLines[0]).to.match(/^[^\n]+\n$/);
      expect(lines[0]._aws.Timestamp).to.be.within(Date.now() - 1000, Date.now());
      expect(lines[0]._aws.CloudWatchMetrics).to.deep.equal([{ Namespace: 'DS2/AI',
         Dimensions: [[], ['verdict','mode'], ['verdict']], Metrics: [{ Name: 'judge.verdict', Unit: 'Count' }] }]);
      expect(lines[0]).to.include({ verdict: 'disagree', mode: 'enforce', 'judge.verdict': 1 });
   });

   it('requires exact opt-in, omits unknown values and tolerates failed stdout', () => {
      for (const value of [undefined, 'off', 'true', 'ON']) {
         if (value === undefined) delete process.env.METRICS_EMF;
         else process.env.METRICS_EMF = value;
         metrics.emit('ai.autoPosted');
      }
      process.env.METRICS_EMF = 'on';
      metrics.emit('bedrock.costUsd', null);
      expect(lines).to.be.empty;
      const capture = process.stdout.write;
      process.stdout.write = () => { throw new Error('closed'); };
      try { expect(() => metrics.emit('ai.autoPosted')).not.to.throw(); }
      finally { process.stdout.write = capture; }
   });

   it('suppresses rolled-back tracker outcomes and publishes after outer commit', async () => {
      const rollback = Promise.reject(new Error('rollback'));
      metrics.outcome({ isTransaction: true, executionPromise: rollback }, 'ai.autoPosted', {});
      let commit;
      const executionPromise = new Promise(resolve => { commit = resolve; });
      metrics.outcome({ isTransaction: true, executionPromise }, 'ai.autoPosted', {});
      expect(lines).to.be.empty;
      commit();
      await executionPromise;
      expect(lines.map(l => l['ai.autoPosted'])).to.deep.equal([1]);
   });

   it('reports priced zeroes, latency, terminal errors and malformed JSON without changing invocation results', async () => {
      const audit = [];
      const db = () => ({ insert: row => ({ returning: async () => { audit.push(row); return [1]; } }) });
      const options = { db, accountId: 7, system: 'private test input', messages: [], feature: 'category_haiku', knownNames: [],
         modelId: 'us.anthropic.claude-haiku-5-5' };
      const reply = text => ({ output: { message: { content: [{ text }] } } });
      const replies = [reply('{"ok":true}'), reply('invalid')];
      bedrock._setClientsForTest({ bedrockClient: { send: async () => {
         if (replies.length) return replies.shift();
         throw new Error('fixture failure');
      } }, s3Client: { send: async () => {} } });
      expect((await bedrock.invokeBedrockClaude(options)).json).to.deep.equal({ ok: true });
      for (const status of ['malformed', 'error']) {
         const err = await bedrock.invokeBedrockClaude(options).catch(e => e);
         expect(err.status).to.equal(status);
      }
      expect(audit.map(r => r.status)).to.deep.equal(['ok', 'malformed', 'error']);
      expect(audit[0].cost_usd).to.equal(0);
      expect(lines.filter(l => 'bedrock.latencyMs' in l)).to.have.length(3);
      expect(lines.filter(l => l['bedrock.costUsd'] === 0)).to.have.length(3);
      expect(lines.filter(l => l['bedrock.error'] === 1)).to.have.length(2);
      expect(JSON.stringify(lines)).not.to.include('private test input');
   });

   it('labels backup judge attempts while preserving the chosen model and verdict', async () => {
      const features = [];
      const result = await judge.review({ input: { history: [] }, models: ['primary', 'backup'], knownNames: [],
         redact: async value => ({ redacted: value }), bedrockInvoker: async call => {
            features.push(call.feature);
            if (call.modelId === 'primary') throw new Error('timeout');
            return { json: { ...judge.unsure('review'), verdict: 'agree' } };
         } });
      expect(result).to.include({ model: 'backup', verdict: 'agree' });
      expect(features).to.deep.equal(['tracker_judge', 'tracker_judge_fallback']);
   });

   it('emits correction fields only for successful edits to auto-posts', async () => {
      const db = buildStubDb({ customer_transactions: [{ account_id: 7, transaction_id: 1,
         customer_id: 10, source_timesheet_entry_id: 18, note: '', total_transaction: 0 }],
         customers: [{ account_id: 7, customer_id: 10 }], ai_reviewer_corrections: [] });
      const raw = db.raw;
      let eligible = true;
      db.raw = (sql, ...args) => sql.startsWith('SELECT 1 FROM public.customer_transactions tx') ?
         { rows: eligible ? [{}] : [] } : raw(sql, ...args);
      const edit = note => applyTransactionEdit({ db, accountId: 7, transactionId: 1, updates: { note }, editingUserId: 3 });
      const r = await edit('first note');
      expect(r.updatedTransaction.note).to.equal('first note');
      expect(db._store.ai_reviewer_corrections[0].timesheet_entry_id).to.equal(18);
      await edit('first note');
      eligible = false;
      await edit('second note');
      expect(lines.map(l => [l.field, l['ai.corrected']])).to.deep.equal([['note',1]]);
      expect(JSON.stringify(lines)).not.to.include('first note');
   });

   it('counts an unresolved business hold while preserving pending-retry eligibility', async () => {
      const { processEntry } = require('../../src/endpoints/timesheets/auto-ingest-orchestrator');
      const entry = { timesheet_entry_id: 12, account_id: 7, entity: 'fixture' };
      let patch;
      function db() {
         return { where() { return this; }, whereRaw() { return this; }, update: async value => { patch = value; return 1; },
            insert() { return this; }, onConflict() { return this; }, ignore: async () => {} };
      }
      db.raw = sql => sql.startsWith('SELECT') ? { rows: [{ assigned: null, matches: [], ids: [] }] } : sql;
      const result = await processEntry({ db, accountId: 7, userId: 3, entry });
      expect(result).to.deep.equal({ entryId: 12, decision: 'hold', reason: 'entity_unknown', costUsd: 0 });
      expect(patch).not.to.have.property('ai_attempted_at');
      expect(patch.ai_payload).to.include('entity_hold_epoch');
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include({ 'ai.held': 1, reason: 'entity_unknown' });
   });

   it('compares complete UTC days and revisits late edits using distinct posting cohorts', async () => {
      const db = { raw: async (sql, p) => {
         expect(p.to).to.equal('2026-11-27');
         expect(sql).to.include('count(DISTINCT (account_id, id))');
         return { rows: [
            { day: '2026-11-10', processed: 4, posted: 4, corrected: 1, changed: true },
            { day: '2026-11-20', processed: 1, posted: 1, corrected: 0 },
            { day: '2026-11-26', processed: 10, posted: 5, corrected: 0 },
            { day: '2026-11-27', processed: 10, posted: 4, corrected: 0 }
         ] };
      } };
      await publishDaily(db, new Date('2026-11-28T00:10:00Z'));
      expect(lines[0]['ai.previousWeekAutoPostPct']).to.equal(75);
      expect(lines[1]['ai.dailyAutoPostPct']).to.equal(40);
      expect(lines.slice(2).map(l => [l.cohortDay, l['ai.dailyCorrectionPct']])).to.deep.equal([
         ['2026-11-10',25], ['2026-11-27',0]]);
   });

   it('a judge result without verdict or mode still sends both dimensions', () => {
      const metrics = require('../../src/utils/metrics');
      const previous = process.env.METRICS_EMF;
      process.env.METRICS_EMF = 'on';
      const lines = [];
      const write = process.stdout.write;
      process.stdout.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
      try { metrics.outcome({}, null, {}, {}); } finally { process.stdout.write = write; if (previous === undefined) delete process.env.METRICS_EMF; else process.env.METRICS_EMF = previous; }
      const event = JSON.parse(lines.find(l => l.includes('judge.verdict')));
      expect(event).to.include({ verdict: 'unavailable', mode: 'unknown' });
   });
});
