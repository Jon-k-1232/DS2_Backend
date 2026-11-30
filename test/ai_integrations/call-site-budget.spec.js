const bedrock = require('../../src/ai_integrations/bedrock');

const HAIKU_45 = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const SONNET_45 = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
const HAIKU_55 = 'us.anthropic.claude-haiku-5-5';
const SONNET_55 = 'us.anthropic.claude-sonnet-5-5';

const { inferCategorization } = require('../../src/ai_integrations/categoryInference');
const { matchCustomer } = require('../../src/ai_integrations/customerMatching');

describe('Bedrock call-site output budgets', () => {
   const previous = process.env.AI_MODEL_PRIMARY;
   afterEach(() => {
      if (previous === undefined) delete process.env.AI_MODEL_PRIMARY;
      else process.env.AI_MODEL_PRIMARY = previous;
   });

   for (const [model, expected] of [[HAIKU_45, 400], [HAIKU_55, 1500]]) {
      it(`categoryInference sends maxTokens ${expected} for ${model}`, async () => {
         process.env.AI_MODEL_PRIMARY = model;
         const calls = [];
         await inferCategorization({
            redactedRow: {}, refData: {}, accountId: 1,
            bedrockInvoker: async ({ modelId, maxTokens }) => {
               calls.push({ modelId, maxTokens });
               return { json: null, cost: 0 };
            }
         });
         expect(calls).to.deep.equal([{ modelId: model, maxTokens: expected }]);
      });
   }

   it('customerMatching sends the on-prem budget whatever the primary model is', async () => {
      process.env.AI_MODEL_PRIMARY = SONNET_55;
      const calls = [];
      await matchCustomer({
         searchName: 'John Smith Jr',
         customerCatalog: [{ customer_id: 3, display_name: 'Smith, John' }],
         accountId: 1,
         llmSkipThreshold: 1.01,
         localInvoker: async ({ modelId, maxTokens, temperature }) => {
            calls.push({ modelId, maxTokens, temperature });
            return { status: 'ok', json: { match_id: null }, cost: 0 };
         }
      });
      expect(calls).to.deep.equal([{ modelId: 'local.nemotron-super', maxTokens: 600, temperature: 0 }]);
   });

   describe('account audit narrative', () => {
      // No names on file: only the budgets are under test.
      const db = () => ({ where: () => ({ first: async () => undefined, select: async () => [] }) });
      const path = require.resolve('../../src/endpoints/accountAudit/account-audit-narrative');
      const original = bedrock.invokeBedrockClaude;
      const cached = require.cache[path];
      afterEach(() => {
         bedrock.invokeBedrockClaude = original;
         delete require.cache[path];
         if (cached) require.cache[path] = cached;
      });

      it('restores the audit temperature and budget for a legacy fallback', async () => {
         const previousLight = process.env.AI_MODEL_LIGHT;
         try {
            process.env.AI_MODEL_PRIMARY = HAIKU_55;
            process.env.AI_MODEL_LIGHT = HAIKU_45;
            const calls = [];
            bedrock.invokeBedrockClaude = async ({ modelId, maxTokens, temperature }) => {
               calls.push({ modelId, maxTokens, temperature });
               if (modelId === HAIKU_55) throw new Error('unavailable');
               return { json: { narrative: 'Clean.' } };
            };
            delete require.cache[path];
            const result = await require(path).generateAuditNarrative({ auditResult: {}, accountId: 1, db });
            expect(result.model).to.equal(HAIKU_45);
            expect(calls).to.deep.equal([
               { modelId: HAIKU_55, maxTokens: 1500, temperature: undefined },
               { modelId: HAIKU_45, maxTokens: 900, temperature: 0.1 }
            ]);
         } finally {
            if (previousLight === undefined) delete process.env.AI_MODEL_LIGHT;
            else process.env.AI_MODEL_LIGHT = previousLight;
         }
      });

      for (const [model, expected] of [[HAIKU_45, 900], [SONNET_45, 900], [HAIKU_55, 1500]]) {
         it(`sends maxTokens ${expected} for ${model} and keeps an unknown cost null`, async () => {
            const calls = [];
            // The module binds the invoker at load time, so stub before loading.
            bedrock.invokeBedrockClaude = async ({ modelId, maxTokens }) => {
               calls.push({ modelId, maxTokens });
               return { json: { narrative: 'Clean.' }, cost: null };
            };
            process.env.AI_MODEL_PRIMARY = model;
            delete require.cache[path];
            const { generateAuditNarrative } = require(path);
            const result = await generateAuditNarrative({ auditResult: {}, accountId: 1, db });
            expect(calls).to.deep.equal([{ modelId: model, maxTokens: expected }]);
            expect(result.cost).to.equal(null);
         });
      }
   });
});
