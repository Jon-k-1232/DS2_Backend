const judge = require('../../src/ai_integrations/judge');
const bedrock = require('../../src/ai_integrations/bedrock');
const { proposed, score } = require('../../scripts/judge/measure-judge');
const agree = { verdict: 'agree', fields: Object.fromEntries(judge.fields.map(k => [k, 'ok'])), reason: 'Consistent', suggested: {} };

describe('Bedrock judge', () => {
   for (const [id, omit] of [
      ['us.anthropic.claude-haiku-3-5-20241022-v1:0', false], ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', false],
      ['us.anthropic.claude-haiku-4-5-20251001-v1:0', false], ['us.anthropic.claude-haiku-5-5', true],
      ['us.anthropic.claude-opus-5-5', true], ['anthropic.claude-fable-5', true], ['openai.gpt-6.2-sol', true]
   ]) it('handles temperature for ' + id, () => expect(bedrock.omitsTemperature(id)).to.equal(omit));

   it('uses Converse with a reasoning budget and reads only text for both entry points', async () => {
      const commands = [];
      bedrock._setClientsForTest({ bedrockClient: { send: async command => {
         commands.push(command);
         return { output: { message: { content: [{ reasoningContent: { reasoningText: { text: '{"private":true}' } } },
            { text: 'Answer {"ok":true} then {"next":false}' }] } } };
      } }, s3Client: { send: async () => {} } });
      try {
         for (const invoke of [bedrock.invokeBedrockClaude, bedrock.invokeBedrockModel]) {
            const result = await invoke({ modelId: 'us.anthropic.claude-opus-5-5', messages: [], maxTokens: 400, knownNames: [] });
            expect(result.json).to.deep.equal({ ok: true });
            expect(result.text).to.equal('Answer {"ok":true} then {"next":false}');
         }
         for (const cmd of commands) expect(cmd.input.inferenceConfig).to.deep.equal({ maxTokens: 1500 });
      } finally { bedrock._setClientsForTest(); }
   });

   const review = bedrockInvoker => judge.review({ input: { history: [], notes: 'private' }, models: ['primary', 'fallback'],
      redact: async () => ({ redacted: 'clean' }), bedrockInvoker });
   it('validates all keys and retries a malformed response once', async () => {
      let calls = 0;
      const record = await review(async request => {
         expect(request.messages[0].content[0].text).not.to.include('private');
         return ++calls === 1 ? { json: { ...agree, fields: {}, extra: true } } :
            { text: 'Wrapped JSON ' + JSON.stringify(agree), cost: null };
      });
      expect(calls).to.equal(2);
      expect(record).to.include({ verdict: 'agree', model: 'primary', cost_usd: null });
      expect(judge.valid({ ...agree, suggested: { billable: 1 } })).to.equal(false);
   });
   it('returns unsure after two invalid answers', async () => {
      let calls = 0;
      const record = await review(async () => { calls++; return { json: {} }; });
      expect(calls).to.equal(2);
      expect(record.verdict).to.equal('unsure');
      expect(record).not.to.have.property('error');
   });
   it('discards a truncated verdict and uses the fallback judge', async () => {
      const record = await review(async ({ modelId }) => modelId === 'primary' ?
         { status: 'truncated', text: JSON.stringify(agree) } : { status: 'ok', json: judge.unsure('Review') });
      expect(record).to.include({ model: 'fallback', verdict: 'unsure' });
   });
   it('passes its known names to the invoker', async () => {
      let sent;
      await judge.review({ input: { history: [] }, models: ['primary'], knownNames: ['Priya Raman'],
         redact: async value => ({ redacted: value }), bedrockInvoker: async request => {
            sent = request.knownNames;
            return { status: 'ok', json: agree };
         } });
      expect(sent).to.deep.equal(['Priya Raman']);
   });
   for (const status of ['pii_blocked', 'pii_unchecked']) {
      it(`reports ${status} as unavailable without trying the fallback judge`, async () => {
         let calls = 0;
         const record = await review(async () => { calls++; return { status, json: null, text: '', cost: 0 }; });
         expect(calls).to.equal(1);
         expect(record).to.include({ verdict: 'unsure', error: status, model: 'primary', cost_usd: 0 });
      });
   }
   it('keeps same-family verdicts in shadow, excludes gpt-oss, defaults invalid modes to off', () => {
      expect(judge.settings({ TIME_TRACKER_JUDGE: 'enforce', AI_MODEL_JUDGE: 'us.anthropic.claude-opus-5-5',
         AI_MODEL_JUDGE_FALLBACK: 'openai.gpt-oss-120b' })).to.deep.equal({
         mode: 'shadow', models: ['us.anthropic.claude-opus-5-5'] });
      expect(judge.settings({ TIME_TRACKER_JUDGE: 'typo' }).mode).to.equal('off');
   });
   it('scores uncorrected legacy jobs and billability as possible false positives', () => {
      const original = proposed({ customer_job_id: 45, is_transaction_billable: false }, []);
      expect(original).to.include({ customer_job_id: 45, is_transaction_billable: false });
      const groups = new Map();
      score(groups, 'a', 'job', 'wrong', original.customer_job_id !== 45);
      expect([...groups.values()][0].fp).to.equal(1);
   });
});
