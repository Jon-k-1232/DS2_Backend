const { invokeBedrockClaude, invokeBedrockModel, outputBudget, _setClientsForTest, _parseAnthropicJson } =
   require('../../../src/ai_integrations/bedrock');
const { NATIVE_ID, addNativeModel, removeNativeModel } = require('../../fixtures/nativeClaudeModel');

const _bedrockResponse = ({ text = '{"ok":true}', inputTokens = 100, outputTokens = 50 } = {}) => ({
   stopReason: 'end_turn',
   output: { message: { content: [{ text }] } },
   usage: { inputTokens, outputTokens }
});

describe('bedrock invokeBedrockClaude', () => {
   require('../../utils/trackerAiEnv').enableStubbedTrackerAi();
   afterEach(() => _setClientsForTest({ bedrockClient: null, s3Client: null }));

   it('parses a valid JSON response and returns json + costs', async () => {
      const fakeClient = { send: () => Promise.resolve(_bedrockResponse({ text: '{"category_confidence":0.9,"ai_reason":"clear"}', inputTokens: 1000, outputTokens: 100 })) };
      _setClientsForTest({ bedrockClient: fakeClient, s3Client: null });
      const result = await invokeBedrockClaude({
         modelId: 'us.anthropic.claude-haiku-5-5',
         system: 'sys',
         messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
         accountId: 1,
         feature: 'category_haiku',
         knownNames: []
      });
      expect(result.json).to.deep.equal({ category_confidence: 0.9, ai_reason: 'clear' });
      expect(result.inputTokens).to.equal(1000);
      expect(result.outputTokens).to.equal(100);
      expect(result.cost).to.be.greaterThan(0);
      expect(result.requestId).to.be.a('string');
      expect(result.latencyMs).to.be.a('number');
   });

   it('retries once on ThrottlingException then succeeds', async () => {
      let calls = 0;
      const throttle = Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
      const fakeClient = {
         send: () => {
            calls += 1;
            if (calls === 1) return Promise.reject(throttle);
            return Promise.resolve(_bedrockResponse({ text: '{"ok":true}' }));
         }
      };
      _setClientsForTest({ bedrockClient: fakeClient, s3Client: null });
      const result = await invokeBedrockClaude({
         modelId: 'us.anthropic.claude-haiku-5-5',
         system: 'sys',
         messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
         accountId: 1,
         feature: 'smoke_test',
         piiFree: true
      });
      expect(calls).to.equal(2);
      expect(result.json).to.deep.equal({ ok: true });
   });

   it('throws after retry exhaustion', async () => {
      const fakeClient = {
         send: () => Promise.reject(Object.assign(new Error('still throttled'), { name: 'ThrottlingException' }))
      };
      _setClientsForTest({ bedrockClient: fakeClient, s3Client: null });
      let caught = null;
      try {
         await invokeBedrockClaude({
            modelId: 'us.anthropic.claude-haiku-5-5',
            system: 'sys',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            accountId: 1,
            feature: 'smoke_test',
            piiFree: true
         });
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
      expect(caught.requestId).to.be.a('string');
      expect(caught.status).to.equal('error');
   });

   it('throws when response is malformed JSON (no JSON object found)', async () => {
      const fakeClient = { send: () => Promise.resolve(_bedrockResponse({ text: 'not-json-at-all' })) };
      _setClientsForTest({ bedrockClient: fakeClient, s3Client: null });
      let caught = null;
      try {
         await invokeBedrockClaude({
            modelId: 'us.anthropic.claude-haiku-5-5',
            system: 'sys',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            accountId: 1,
            feature: 'category_haiku',
            knownNames: []
         });
      } catch (e) {
         caught = e;
      }
      expect(caught).to.be.an('error');
   });
});

describe('Bedrock Converse', () => {
   require('../../utils/trackerAiEnv').enableStubbedTrackerAi();
   it('denies tracker model calls before invoking the SDK when the profile or account is disabled', async () => {
      let sends = 0;
      _setClientsForTest({ bedrockClient: { send: async () => { sends++; } } });
      for (const [profile, accountId] of [['ds2-sandbox-no-aws', 7], ['unit-test', 9]]) {
         const restore = require('../../utils/trackerAiEnv').setTrackerAiEnv('test', profile, '7');
         try {
            const result = await invokeBedrockModel({ modelId: 'us.anthropic.claude-haiku-5-5', accountId,
               knownNames: [], messages: [], feature: 'upload_description_check' });
            expect(result.status).to.equal('disabled');
         } finally { restore(); }
      }
      expect(sends).to.equal(0);
   });
   before(addNativeModel);
   after(removeNativeModel);
   afterEach(() => _setClientsForTest());

   it('refuses a retired model on both entry points before sending or auditing', async () => {
      let sends = 0, rows = 0;
      const db = () => ({ insert: () => ({ returning: async () => { rows++; return [1]; } }) });
      _setClientsForTest({ bedrockClient: { send: async () => { sends++; } }, s3Client: { send: async () => {} } });
      for (const modelId of ['us.anthropic.claude-haiku-4-5-20251001-v1:0', 'us.openai.gpt-5']) {
         for (const invoke of [invokeBedrockModel, invokeBedrockClaude]) {
            const error = await invoke({ modelId, messages: [], db, accountId: 1, piiFree: true }).catch(err => err);
            expect(error).to.be.an('error');
            expect(error.message).to.equal(`Model ${modelId} is retired: DS2 uses only the newest model versions`);
         }
      }
      expect([sends, rows]).to.deep.equal([0, 0]);
   });

   it('returns a text-only answer and passes temperature to a model that takes it', async () => {
      let config;
      _setClientsForTest({ bedrockClient: { send: async command => {
         config = command.input.inferenceConfig;
         return { stopReason: 'end_turn', output: { message: { content: [{ text: '{"ok":true}' }] } } };
      } }, s3Client: { send: async () => {} } });
      const result = await invokeBedrockModel({ modelId: NATIVE_ID,
         messages: [], maxTokens: 400, temperature: 0.1, knownNames: [] });
      expect(config).to.deep.equal({ maxTokens: 400, temperature: 0.1 });
      expect(result).to.include({ status: 'ok', text: '{"ok":true}' });
      expect(result.json).to.deep.equal({ ok: true });
   });

   it('omits temperature and applies the reasoning output budget for a Fable id', async () => {
      let config;
      _setClientsForTest({ bedrockClient: { send: async command => {
         config = command.input.inferenceConfig;
         return { stopReason: 'end_turn', output: { message: { content: [{ text: '{"ok":true}' }] } } };
      } }, s3Client: { send: async () => {} } });
      const options = { modelId: 'us.anthropic.claude-fable-5-2', messages: [], maxTokens: 400, temperature: 0.1, knownNames: [] };
      for (const invoke of [invokeBedrockModel, invokeBedrockClaude]) {
         config = undefined;
         const result = await invoke(options);
         expect(config).to.deep.equal({ maxTokens: 1500 });
         expect(result.json).to.deep.equal({ ok: true });
      }
   });

   it('rejects even parseable JSON at max_tokens and audits its usage and cost', async () => {
      const audit = [];
      const db = () => ({ insert: row => ({ returning: async () => { audit.push(row); return [1]; } }) });
      const response = { stopReason: 'max_tokens', usage: { inputTokens: 12, outputTokens: 1500 },
         output: { message: { content: [{ text: '{"ok":true}' }] } } };
      _setClientsForTest({ bedrockClient: { send: async () => response }, s3Client: { send: async () => {} } });
      const options = { modelId: 'us.anthropic.claude-haiku-5-5', messages: [], db, accountId: 1, knownNames: [] };
      const result = await invokeBedrockModel(options);
      expect(result).to.include({ status: 'truncated', json: null, text: '', cost: 0.000826 });
      const error = await invokeBedrockClaude(options).catch(err => err);
      expect(error).to.be.an('error');
      expect(error.status).to.equal('truncated');
      expect(error.message).to.include('max_tokens');
      expect(audit).to.have.length(2);
      for (const row of audit) expect(row).to.include({
         status: 'truncated', input_tokens: 12, output_tokens: 1500, cost_usd: 0.000826
      });
   });

   // GPT-6.2 reports most of the prompt as a cache write, with input tokens near 2.
   const cached = { inputTokens: 2, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 5000 };
   const converseUsage = { inputTokens: 2, outputTokens: 100, cacheReadInputTokens: 1000, cacheWriteInputTokens: 5000 };
   const invokeModelUsage = { input_tokens: 2, output_tokens: 100, cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 5000 };
   for (const [name, invoke, modelId, cost] of [
      ['Converse', invokeBedrockModel, 'us.openai.gpt-6.2-astra', 0.059858],
      ['InvokeModel', invokeBedrockClaude, NATIVE_ID, 0.006852]
   ]) {
      it(`prices cached prompt tokens reported by ${name}`, async () => {
         const audit = [];
         const db = () => ({ insert: row => ({ returning: async () => { audit.push(row); return [1]; } }) });
         const text = '{"ok":true}';
         _setClientsForTest({ bedrockClient: { send: async command => command.input.body
            ? { body: Buffer.from(JSON.stringify({ content: [{ type: 'text', text }], usage: invokeModelUsage })) }
            : { stopReason: 'end_turn', output: { message: { content: [{ text }] } }, usage: converseUsage }
         }, s3Client: { send: async () => {} } });
         const result = await invoke({ modelId, messages: [], db, accountId: 1, knownNames: [] });
         expect(result).to.include({ status: 'ok', ...cached, cost });
         expect(audit).to.have.length(1);
         expect(audit[0]).to.include({ input_tokens: 2, output_tokens: 100, cost_usd: cost });
         // ai_call_log has no cache columns.
         expect(Object.keys(audit[0]).filter(key => /cache/i.test(key))).to.deep.equal([]);
      });
   }

   it('keeps the cache counts of a truncated answer from both response shapes', () => {
      const parsed = _parseAnthropicJson({ stop_reason: 'max_tokens', content: [], usage: invokeModelUsage });
      expect(parsed).to.include({ truncated: true, ...cached });
   });

   it('prices the cache write of a truncated Converse answer', async () => {
      _setClientsForTest({ bedrockClient: { send: async () => ({ stopReason: 'max_tokens', usage: converseUsage,
         output: { message: { content: [] } } }) }, s3Client: { send: async () => {} } });
      const result = await invokeBedrockModel({ modelId: 'us.openai.gpt-6.2-sol', messages: [], knownNames: [] });
      expect(result).to.include({ status: 'truncated', ...cached, cost: 0.014964 });
   });

   it('treats model_context_window_exceeded as truncated on both invoke paths', async () => {
      const content = [{ text: '{"ok":true}' }];
      const body = Buffer.from(JSON.stringify({
         stop_reason: 'model_context_window_exceeded', content: [{ type: 'text', text: '{"ok":true}' }]
      }));
      _setClientsForTest({ bedrockClient: { send: async command => command.input.body
         ? { body }
         : { stopReason: 'model_context_window_exceeded', output: { message: { content } } }
      }, s3Client: { send: async () => {} } });
      const audit = [];
      const db = () => ({ insert: row => ({ returning: async () => { audit.push(row); return [1]; } }) });
      const options = { modelId: 'us.anthropic.claude-haiku-5-5', messages: [], db, accountId: 1, knownNames: [] };
      const message ='Bedrock response truncated (model_context_window_exceeded)';
      const result = await invokeBedrockModel(options);
      expect(result).to.include({ status: 'truncated', json: null, text: '', error: message });
      for (const modelId of [options.modelId, NATIVE_ID]) {
         const error = await invokeBedrockClaude({ ...options, modelId }).catch(err => err);
         expect(error).to.be.an('error');
         expect(error.status).to.equal('truncated');
         expect(error.message).to.equal(message);
      }
      expect(audit).to.have.length(3);
      for (const row of audit) expect(row).to.include({ status: 'truncated', error_message: message });
   });
});

describe('Bedrock output budget', () => {
   it('applies the reasoning floor to Claude 5.5 and GPT-6.2', () => {
      for (const base of [32, 200, 256, 400, 900, 1024, 1500, 11056]) {
         for (const id of ['us.anthropic.claude-haiku-5-5', 'us.anthropic.claude-sonnet-5-5',
            'us.anthropic.claude-opus-5-5', 'us.openai.gpt-6.2-astra', 'us.openai.gpt-6.2-sol']) {
            expect(outputBudget(id, base)).to.equal(Math.max(1500, base));
         }
      }
   });
});

describe('bedrock _parseAnthropicJson', () => {
   it('extracts JSON object embedded in text', () => {
      const raw = JSON.stringify({
         content: [{ type: 'text', text: 'Here is JSON: {"a":1, "b":2} done.' }],
         usage: { input_tokens: 10, output_tokens: 5 }
      });
      const parsed = _parseAnthropicJson(raw);
      expect(parsed.json).to.deep.equal({ a: 1, b: 2 });
      expect(parsed.inputTokens).to.equal(10);
      expect(parsed.outputTokens).to.equal(5);
   });

   it('returns null json when no object found', () => {
      const raw = JSON.stringify({ content: [{ type: 'text', text: 'no json here' }], usage: { input_tokens: 1, output_tokens: 1 } });
      const parsed = _parseAnthropicJson(raw);
      expect(parsed.json).to.equal(null);
   });

   it('returns null entirely on bad input', () => {
      expect(_parseAnthropicJson('not even json')).to.equal(null);
   });
});
