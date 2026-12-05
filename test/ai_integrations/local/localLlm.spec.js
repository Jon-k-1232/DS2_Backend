const { S3Client } = require('@aws-sdk/client-s3');
const { BedrockRuntimeClient } = require('@aws-sdk/client-bedrock-runtime');
const { invokeLocalLlm, TIMEOUT_MS } = require('../../../src/ai_integrations/local/localLlm');
const { matchCustomer, NEEDS_REVIEW_TIER } = require('../../../src/ai_integrations/customerMatching');
const { taskSettings } = require('../../../src/ai_integrations/modelConfig');
const { _setClientsForTest } = require('../../../src/ai_integrations/bedrock');
const { _resetForTest } = require('../../../src/ai_integrations/bedrock/rateLimiter');
const { installStubbedLocalLlm } = require('../../fixtures/integrationHelpers');

// Offline: fetch is stubbed. Names are invented.
const ANSWER = '{"match_id":3,"match_confidence":0.9,"reason":"Priya Raman Jr is on the Raman, Priya account"}';
const reply = (content = ANSWER, extra = {}) => ({
   ok: true, status: 200,
   json: async () => ({ choices: [{ message: { content, ...extra.message }, finish_reason: extra.finish || 'stop' }],
      usage: { prompt_tokens: 210, completion_tokens: 40 } })
});
const hang = (url, { signal }) => new Promise((resolve, reject) => {
   signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
});

describe('on-prem LLM', () => {
   require('../../utils/trackerAiEnv').enableStubbedTrackerAi();
   const saved = {};
   const keys = ['LOCAL_LLM_URL', 'LOCAL_LLM_TOKEN'];
   let originalFetch, originalS3Send, originalBedrockSend, requests, rows, logged, cloudCalls, consoleMethods;
   const db = table => ({ insert: row => ({ returning: async () => { rows.push({ table, ...row }); return [1]; } }) });
   const serve = handler => {
      global.fetch = async (url, init) => { requests.push({ url, ...init }); return handler(url, init); };
   };

   beforeEach(() => {
      for (const key of keys) saved[key] = process.env[key];
      process.env.LOCAL_LLM_URL = 'https://llm.example.invalid/';
      process.env.LOCAL_LLM_TOKEN = 'test-token';
      requests = [];
      rows = [];
      logged = [];
      cloudCalls = 0;
      originalFetch = global.fetch;
      originalS3Send = S3Client.prototype.send;
      originalBedrockSend = BedrockRuntimeClient.prototype.send;
      S3Client.prototype.send = async () => { cloudCalls++; };
      BedrockRuntimeClient.prototype.send = async () => { cloudCalls++; throw new Error('no cloud'); };
      _setClientsForTest({ bedrockClient: { send: async () => { cloudCalls++; throw new Error('no cloud'); } },
         s3Client: { send: async () => { cloudCalls++; } } });
      consoleMethods = ['log', 'warn', 'error', 'info'].map(name => [name, console[name]]);
      for (const [name] of consoleMethods) console[name] = (...args) => logged.push(args.map(String).join(' '));
      _resetForTest();
      serve(() => reply());
   });
   afterEach(() => {
      for (const [name, method] of consoleMethods) console[name] = method;
      for (const key of keys) {
         if (saved[key] === undefined) delete process.env[key];
         else process.env[key] = saved[key];
      }
      global.fetch = originalFetch;
      S3Client.prototype.send = originalS3Send;
      BedrockRuntimeClient.prototype.send = originalBedrockSend;
      _setClientsForTest();
      _resetForTest();
   });

   const call = (extra = {}) => invokeLocalLlm({
      ...taskSettings('customer_tiebreak'), system: 'Match the Raman customer.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Search name: "Priya Raman Jr"' }] }],
      accountId: 7, userId: 3, timesheetEntryId: 12, feature: 'customer_match', db, ...extra
   });
   const expectNoText = () => {
      expect(JSON.stringify([rows, logged])).not.to.match(/Priya|Raman|Search name|match_id/);
      expect(cloudCalls).to.equal(0);
   };

   describe('localLlm client', () => {
      it('denies a configured office model when the sandbox profile forbids AI', async () => {
         const restore = require('../../utils/trackerAiEnv').setTrackerAiEnv('on', 'ds2-sandbox-no-aws');
         try {
            expect((await call()).status).to.equal('disabled');
            expect(requests).to.be.empty;
         } finally { restore(); }
      });

      it('posts an OpenAI-compatible request and returns the parsed answer', async () => {
         const result = await call();
         expect(requests).to.have.length(1);
         expect(requests[0].url).to.equal('https://llm.example.invalid/v1/chat/completions');
         expect(requests[0]).to.include({ method: 'POST', redirect: 'error' });
         expect(requests[0].headers.Authorization).to.equal('Bearer test-token');
         expect(requests[0].signal).to.be.an.instanceof(AbortSignal);
         expect(JSON.parse(requests[0].body)).to.deep.equal({
            model: 'nemotron-super', temperature: 0, max_tokens: 600,
            messages: [{ role: 'system', content: 'Match the Raman customer.' },
               { role: 'user', content: 'Search name: "Priya Raman Jr"' }]
         });
         expect(result).to.include({ status: 'ok', cost: 0, inputTokens: 210, outputTokens: 40 });
         expect(result.json.match_id).to.equal(3);
         expect(result.text).to.equal(ANSWER);
         expect(result.usage).to.deep.equal({ prompt_tokens: 210, completion_tokens: 40 });
         expect(result.latency).to.be.a('number');
         expect(TIMEOUT_MS).to.equal(30000);
      });

      for (const [name, extra, expected] of [
         ['the default timeout', {}, String(TIMEOUT_MS)],
         ['a caller timeout', { timeoutMs: 4500 }, '4500'],
         ['a fractional timeout as an integer', { timeoutMs: 4500.7 }, '4500'],
         ['a sub-millisecond timeout', { timeoutMs: 0.5 }, '1'],
         ['a zero timeout', { timeoutMs: 0 }, '1'],
         ['the largest timer delay', { timeoutMs: 2147483647 }, '2147483647'],
         ['an overflowing timeout', { timeoutMs: 2147483648 }, '1']
      ]) {
         it('sends X-Timeout-Ms for ' + name, async () => {
            const originalSetTimeout = global.setTimeout;
            const delays = [];
            global.setTimeout = (fn, ms, ...args) => {
               delays.push(ms);
               return originalSetTimeout(fn, ms, ...args);
            };
            try {
               await call(extra);
            } finally {
               global.setTimeout = originalSetTimeout;
            }
            expect(requests[0].headers['X-Timeout-Ms']).to.equal(expected);
            expect(delays).to.include(Number(expected));
         });
      }

      for (const upstream of ['nemotron', 'gemma']) {
         it(`records the ${upstream} upstream as metadata`, async () => {
            serve(() => ({ ...reply(), headers: new Headers({ 'X-Upstream': upstream }) }));
            const result = await call();
            expect(result.upstream).to.equal(upstream);
            expect(logged).to.deep.equal([`[local-llm] request ${result.requestId} served by upstream ${upstream}`]);
            expectNoText();
         });
      }

      for (const [name, headers] of [['missing', {}], ['unrecognized', { 'X-Upstream': 'Priya Raman' }]]) {
         it(`records no upstream when the header is ${name}`, async () => {
            serve(() => ({ ...reply(), headers: new Headers(headers) }));
            expect((await call()).upstream).to.equal(null);
            expectNoText();
         });
      }

      it('writes a metadata-only audit row and never stores or logs prompt or response text', async () => {
         await call();
         expect(rows).to.have.length(1);
         expect(rows[0]).to.include({ table: 'ai_call_log', provider: 'local', model_id: 'local.nemotron-super',
            feature: 'customer_match', account_id: 7, user_id: 3, timesheet_entry_id: 12, input_tokens: 210,
            output_tokens: 40, cost_usd: 0, status: 'ok', error_message: null, s3_log_key: null });
         expect(rows[0].latency_ms).to.be.a('number');
         // Metadata columns only: there is nowhere for prompt or response text.
         expect(Object.keys(rows[0])).to.have.members(['table', 'request_id', 'account_id', 'user_id',
            'timesheet_entry_id', 'provider', 'feature', 'model_id', 'input_tokens', 'output_tokens', 'cost_usd',
            'latency_ms', 'status', 'error_message', 's3_log_key']);
         expectNoText();
      });

      for (const [name, content, extra] of [
         ['reasoning inside think tags', `<think>Maybe {"match_id":99}</think>\n${ANSWER}`],
         ['reasoning with no opening tag', `Maybe {"match_id":99}</think>${ANSWER}`],
         ['a separate reasoning field', ANSWER, { message: { reasoning_content: '{"match_id":99}' } }],
         ['prose around the object', `The answer is ${ANSWER} as shown.`]
      ]) {
         it('ignores ' + name, async () => {
            serve(() => reply(content, extra));
            expect((await call()).json.match_id).to.equal(3);
         });
      }

      for (const key of keys) {
         it(`is disabled without ${key} and makes no network call`, async () => {
            delete process.env[key];
            const result = await call();
            expect(result).to.include({ status: 'disabled', json: null, cost: 0 });
            expect(requests).to.be.empty;
            expect(rows[0]).to.include({ provider: 'local', status: 'disabled' });
            expectNoText();
         });
      }

      for (const [name, handler, status] of [
         ['HTTP 429', () => ({ ok: false, status: 429 }), 'busy'],
         ['HTTP 503', () => ({ ok: false, status: 503 }), 'busy'],
         ['HTTP 401', () => ({ ok: false, status: 401 }), 'error'],
         ['a network failure', () => { throw Object.assign(new Error('Priya Raman'), { cause: { code: 'ECONNREFUSED' } }); }, 'error'],
         ['a body that is not JSON', () => ({ ok: true, json: async () => { throw new Error('Unexpected token in Priya Raman'); } }), 'error'],
         ['an answer without a JSON object', () => reply('Priya Raman'), 'malformed'],
         ['an empty envelope', () => ({ ok: true, json: async () => ({}) }), 'malformed'],
         ['a cut-off answer', () => reply(ANSWER, { finish: 'length' }), 'truncated']
      ]) {
         it(`reports ${status} for ${name}`, async () => {
            serve(handler);
            const result = await call();
            expect(result).to.include({ status, json: null, cost: 0 });
            expect(rows).to.have.length(1);
            expect(rows[0].status).to.equal(status);
            expect(String(result.error)).not.to.include('Priya');
            expectNoText();
         });
      }

      it('aborts a slow request and reports timeout', async () => {
         serve(hang);
         const result = await call({ timeoutMs: 10 });
         expect(result).to.include({ status: 'timeout', json: null });
         expectNoText();
      });

      it('returns the answer when the audit row cannot be written', async () => {
         const result = await call({ db: () => { throw new Error('db down'); } });
         expect(result.status).to.equal('ok');
      });
   });

   describe('customer tiebreak through the real local client', () => {
      const match = () => matchCustomer({
         searchName: 'Priya Raman Jr', customerCatalog: [{ customer_id: 3, display_name: 'Raman, Priya' }],
         accountId: 7, db, llmSkipThreshold: 1.01
      });

      it('calls the on-prem model and never Bedrock', async () => {
         const result = await match();
         expect(result).to.include({ tier: 'llm_tiebreak', customerId: 3, reason: 'llm_picked' });
         expect(requests).to.have.length(1);
         expect(requests[0].body).to.include('Priya Raman Jr');
         expect(rows.map(r => r.provider)).to.deep.equal(['local']);
         expectNoText();
      });

      // The integration specs rely on this stand-in and this near-miss name.
      it('uses a stubbed invokeLocalLlm by default and holds its failure for review', async () => {
         const local = installStubbedLocalLlm();
         try {
            const result = await matchCustomer({
               searchName: 'Glbex Industrys', searchKind: 'business', accountId: 7, db,
               customerCatalog: [
                  { customer_id: 900101, display_name: 'Acme Corp', is_commercial_customer: true },
                  { customer_id: 900102, display_name: 'Globex Industries', is_commercial_customer: true },
                  { customer_id: 900103, display_name: 'Smith, John', is_commercial_customer: false },
                  { customer_id: 900104, display_name: 'Smith, Jane', is_commercial_customer: false },
                  { customer_id: 900105, display_name: 'Wayne Enterprises', is_commercial_customer: true }
               ]
            });
            expect(result).to.include({ tier: NEEDS_REVIEW_TIER, customerId: null, reason: 'local_llm_unavailable' });
            expect(result.candidates.map(c => c.id)).to.include(900102);
            expect(local.calls).to.have.length(1);
            expect(local.calls[0]).to.include({ feature: 'customer_match', modelId: 'local.nemotron-super' });
            expect(requests).to.be.empty;
            expect(cloudCalls).to.equal(0);
         } finally {
            local.restore();
         }
         expect((await match()).tier).to.equal('llm_tiebreak');
      });

      for (const [name, arrange, reason] of [
         ['disabled', () => delete process.env.LOCAL_LLM_TOKEN, 'local_llm_unavailable'],
         ['busy', () => serve(() => ({ ok: false, status: 503 })), 'local_llm_unavailable'],
         ['an error', () => serve(() => { throw new Error('down'); }), 'local_llm_unavailable'],
         ['bad JSON', () => serve(() => reply('{"match_id":')), 'llm_no_match'],
         ['a null match', () => serve(() => reply('{"match_id":null}')), 'llm_no_match']
      ]) {
         it(`holds the row for review on ${name}, with no Bedrock call`, async () => {
            arrange();
            const result = await match();
            expect(result).to.include({ tier: NEEDS_REVIEW_TIER, customerId: null, reason });
            expect(result.candidates.map(c => c.id)).to.deep.equal([3]);
            expectNoText();
         });
      }
   });
});
