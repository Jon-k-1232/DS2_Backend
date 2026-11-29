const bedrock = require('../../src/ai_integrations/bedrock');

const HAIKU_45 = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const SONNET_45 = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const HAIKU_55 = 'us.anthropic.claude-haiku-5-5';
const SONNET_55 = 'us.anthropic.claude-sonnet-5-5';

// These modules read their model ids from env at load time: load a fresh copy
// under the given env, then put the env and require cache back.
const loadWithEnv = (path, env) => {
   const resolved = require.resolve(path);
   const cached = require.cache[resolved];
   const previous = Object.keys(env).map(key => [key, process.env[key]]);
   try {
      Object.assign(process.env, env);
      delete require.cache[resolved];
      return require(resolved);
   } finally {
      for (const [key, value] of previous) {
         if (value === undefined) delete process.env[key];
         else process.env[key] = value;
      }
      delete require.cache[resolved];
      if (cached) require.cache[resolved] = cached;
   }
};

describe('Bedrock call-site output budgets', () => {
   for (const [fast, strong, expected] of [[HAIKU_45, SONNET_45, 400], [HAIKU_55, HAIKU_55, 1500]]) {
      it(`categoryInference sends maxTokens ${expected} for ${fast} and ${strong}`, async () => {
         const { inferCategorization } = loadWithEnv('../../src/ai_integrations/categoryInference', {
            BEDROCK_MODEL_TIMETRACKER_FAST: fast, BEDROCK_MODEL_TIMETRACKER: strong
         });
         const calls = [];
         await inferCategorization({
            redactedRow: {}, refData: {}, accountId: 1,
            // No usable suggestion, so both the fast and the escalation call run.
            bedrockInvoker: async ({ modelId, maxTokens }) => {
               calls.push({ modelId, maxTokens });
               return { json: null, cost: 0 };
            }
         });
         expect(calls).to.deep.equal([{ modelId: fast, maxTokens: expected }, { modelId: strong, maxTokens: expected }]);
      });
   }

   for (const [model, expected] of [[SONNET_45, 200], [SONNET_55, 1500]]) {
      it(`customerMatching sends maxTokens ${expected} for ${model}`, async () => {
         const { matchCustomer } = loadWithEnv('../../src/ai_integrations/customerMatching', { BEDROCK_MODEL_TIMETRACKER: model });
         const calls = [];
         await matchCustomer({
            searchName: 'John Smith Jr',
            customerCatalog: [{ customer_id: 3, display_name: 'Smith, John' }],
            accountId: 1,
            llmSkipThreshold: 1.01,
            bedrockInvoker: async ({ modelId, maxTokens }) => {
               calls.push({ modelId, maxTokens });
               return { json: { match_id: null }, cost: 0 };
            }
         });
         expect(calls).to.deep.equal([{ modelId: model, maxTokens: expected }]);
      });
   }

   describe('account audit narrative', () => {
      const original = bedrock.invokeBedrockClaude;
      afterEach(() => { bedrock.invokeBedrockClaude = original; });

      for (const [model, expected] of [[HAIKU_45, 900], [SONNET_45, 900], [HAIKU_55, 1500]]) {
         it(`sends maxTokens ${expected} for ${model} and keeps an unknown cost null`, async () => {
            const calls = [];
            // The module binds the invoker at load time, so stub before loading.
            bedrock.invokeBedrockClaude = async ({ modelId, maxTokens }) => {
               calls.push({ modelId, maxTokens });
               return { json: { narrative: 'Clean.' }, cost: null };
            };
            const { generateAuditNarrative } = loadWithEnv('../../src/endpoints/accountAudit/account-audit-narrative', {
               BEDROCK_MODEL_AUDIT: model
            });
            const result = await generateAuditNarrative({ auditResult: {}, accountId: 1 });
            expect(calls).to.deep.equal([{ modelId: model, maxTokens: expected }]);
            expect(result.cost).to.equal(null);
         });
      }
   });
});
