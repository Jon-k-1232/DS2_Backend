const bedrock = require('../../src/ai_integrations/bedrock');

const { inferCategorization } = require('../../src/ai_integrations/categoryInference');
const { TASKS, taskSettings } = require('../../src/ai_integrations/modelConfig');
const primary = taskSettings('category_escalation').modelId;
const light = taskSettings('smoke_test').modelId;

const refData = { general_work_descriptions: [{ id: 7, label: 'X' }], job_categories: [], job_types: [] };
const answer = (confidence, id = 7) => ({
   json: { suggested_general_work_description_id: id, category_confidence: confidence, ai_reason: 'r' },
   cost: 0.005
});
const thrown = (message, status) => Object.assign(new Error(message), { status });

// Each step is a result to resolve or an Error to reject, one per expected call.
const run = async ({ steps }) => {
   const calls = [];
   const result = await inferCategorization({
      redactedRow: {}, refData, accountId: 1,
      bedrockInvoker: async ({ modelId }) => {
         const step = steps[Math.min(calls.length, steps.length - 1)];
         calls.push(modelId);
         if (step instanceof Error) throw step;
         return step;
      }
   });
   return { calls, result };
};

describe('categoryInference: both tiers on the same model', () => {
   it('makes one call on low confidence and returns that suggestion', async () => {
      const { calls, result } = await run({ steps: [answer(0.5)] });
      expect(calls).to.deep.equal([primary]);
      expect(result.suggestion).to.include({ suggested_general_work_description_id: 7, category_confidence: 0.5 });
      expect(result).to.include({ modelUsed: primary, totalCost: 0.005, escalated: false });
      expect(result).to.not.have.property('error');
   });

   it('makes one call when the suggestion fails validation', async () => {
      const { calls, result } = await run({ steps: [answer(0.9, 9999)] });
      expect(calls).to.deep.equal([primary]);
      expect(result).to.deep.equal({
         suggestion: null, modelUsed: primary, totalCost: 0.005, escalated: false,
         error: 'sonnet_returned_invalid_suggestion'
      });
   });

   for (const status of ['malformed', 'truncated']) {
      it(`makes one call when the invoker rejects a ${status} response`, async () => {
         const { calls, result } = await run({ steps: [thrown(`${status} output`, status), answer(0.9)] });
         expect(calls).to.deep.equal([primary]);
         expect(result).to.include({ suggestion: null, modelUsed: primary, escalated: false, error: `${status} output` });
      });
   }

   describe('with the real invoker', () => {
      require('../utils/trackerAiEnv').enableStubbedTrackerAi();
      afterEach(() => bedrock._setClientsForTest());

      it('makes one call on invalid JSON', async () => {
         let sends = 0;
         bedrock._setClientsForTest({
            bedrockClient: {
               send: async () => {
                  sends += 1;
                  return { output: { message: { content: [{ text: 'not json' }] } }, stopReason: 'end_turn', usage: {} };
               }
            }
         });
         const result = await inferCategorization({ redactedRow: {}, refData, accountId: 1, knownNames: [] });
         expect(sends).to.equal(1);
         expect(result).to.include({ suggestion: null, escalated: false, error: 'no_json_object_in_response' });
      });

      for (const [name, knownNames, error] of [
         ['blocked prompt', ['Priya Raman'], 'pii_blocked: 1 names'],
         ['unchecked prompt', undefined, 'pii_unchecked: knownNames or piiFree is required']
      ]) {
         it(`sends nothing and does not retry a ${name}`, async () => {
            let sends = 0;
            bedrock._setClientsForTest({ bedrockClient: { send: async () => { sends++; } } });
            const rows = [];
            const db = () => ({ insert: row => ({ returning: async () => { rows.push(row); return [1]; } }) });
            const result = await inferCategorization({ redactedRow: { notes: 'Called Priya Raman' }, refData, accountId: 1, db, knownNames });
            expect(sends).to.equal(0);
            expect(rows).to.have.length(1);
            expect(result).to.include({ suggestion: null, escalated: false, error });
         });
      }
   });

   it('retries once on the same model after throttling', async () => {
      const { calls, result } = await run({ steps: [thrown('ThrottlingException: rate exceeded', 'error'), answer(0.5)] });
      expect(calls).to.deep.equal([primary, primary]);
      expect(result.suggestion).to.include({ suggested_general_work_description_id: 7 });
      expect(result.escalated).to.equal(true);
   });

   it('stops after two calls when throttling persists', async () => {
      const { calls, result } = await run({ steps: [thrown('ThrottlingException: rate exceeded', 'error')] });
      expect(calls).to.deep.equal([primary, primary]);
      expect(result).to.include({ suggestion: null, error: 'ThrottlingException: rate exceeded' });
   });

   it('does not retry a fatal error', async () => {
      const { calls, result } = await run({ steps: [thrown('AccessDeniedException: not authorized', 'error')] });
      expect(calls).to.deep.equal([primary]);
      expect(result).to.include({ suggestion: null, escalated: false });
   });

   describe('different models', () => {
      const originalRole = TASKS.category_first.role;
      before(() => { TASKS.category_first.role = 'light'; });
      after(() => { TASKS.category_first.role = originalRole; });
      for (const [name, first] of [
         ['low confidence', answer(0.5)],
         ['an invalid suggestion', answer(0.9, 9999)],
         ['a malformed response', thrown('no_json_object_in_response', 'malformed')],
         ['a truncated response', thrown('Bedrock response truncated', 'truncated')]
      ]) {
         it(`still makes two calls on ${name}`, async () => {
            const { calls, result } = await run({ steps: [first, answer(0.92)] });
            expect(calls).to.deep.equal([light, primary]);
            expect(result).to.include({ modelUsed: primary, escalated: true });
         });
      }
   });
});
