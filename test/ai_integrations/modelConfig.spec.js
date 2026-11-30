const { ROLES, MODELS, TASKS, taskSettings, priceFor, takesTemperature, rpmFor } = require('../../src/ai_integrations/modelConfig');
const judge = require('../../src/ai_integrations/judge');

describe('Bedrock model configuration', () => {
   it('resolves every task and fallback to a catalog model', () => {
      for (const [name, task] of Object.entries(TASKS)) {
         const { modelId, fallbackModelId, maxTokens, temperature } = taskSettings(name, {});
         expect(MODELS).to.have.property(modelId);
         expect(maxTokens).to.be.at.least(MODELS[modelId].minOutputTokens);
         expect(temperature).to.equal(takesTemperature(modelId) ? task.temperature ?? 0 : undefined);
         if (task.fallbackRole) expect(MODELS).to.have.property(fallbackModelId);
      }
   });

   it('swaps both category tiers, customer matching and audit with one role change', () => {
      const original = ROLES.primary;
      try {
         ROLES.primary = ROLES.lightFallback;
         for (const task of ['category_first', 'category_escalation', 'audit_narrative']) {
            expect(taskSettings(task, {}).modelId).to.equal(ROLES.lightFallback);
         }
         expect(taskSettings('customer_tiebreak', {}).modelId).to.equal(ROLES.onPrem);
      } finally { ROLES.primary = original; }
   });

   it('pins the customer tiebreak to the on-prem model with no fallback or cloud override', () => {
      expect(ROLES.onPrem).to.equal('local.nemotron-super');
      expect(MODELS[ROLES.onPrem]).to.include({ provider: 'local', onPrem: true, takesTemperature: true,
         minOutputTokens: 600, rpm: 30 });
      expect(MODELS[ROLES.onPrem].price).to.deep.equal({ input: 0, output: 0 });
      expect(TASKS.customer_tiebreak).to.deep.equal({ role: 'onPrem', maxTokens: 600, temperature: 0 });
      const cloud = ROLES.primary;
      const env = { AI_MODEL_PRIMARY: cloud, AI_MODEL_LIGHT: cloud, AI_MODEL_ONPREM: cloud, AI_MODEL_ON_PREM: cloud };
      expect(taskSettings('customer_tiebreak', env)).to.deep.equal({
         modelId: 'local.nemotron-super', fallbackModelId: undefined, maxTokens: 600, temperature: 0 });
      expect(Object.entries(MODELS).filter(([, model]) => model.onPrem).map(([id]) => id)).to.deep.equal([ROLES.onPrem]);
   });

   it('allows Fable the token-quota request rate', () => {
      expect(rpmFor('us.anthropic.claude-fable-5-2')).to.equal(300);
   });

   it('applies an emergency override to primary and fallback uses of the role', () => {
      const env = { AI_MODEL_LIGHT: ROLES.lightFallback };
      expect(taskSettings('description_check', env).modelId).to.equal(ROLES.lightFallback);
      expect(taskSettings('smoke_test', env).modelId).to.equal(ROLES.lightFallback);
      expect(taskSettings('audit_narrative', env).fallbackModelId).to.equal(ROLES.lightFallback);
   });

   it('keeps both pinned judges independent of the primary provider', () => {
      for (const id of [ROLES.judge, ROLES.judgeFallback]) {
         expect(MODELS[id].provider).not.to.equal(MODELS[ROLES.primary].provider);
      }
   });

   it('uses conservative settings for an unknown ID and warns only once', () => {
      const id = 'unlisted-model-test';
      const env = { AI_MODEL_PRIMARY: id, TIME_TRACKER_JUDGE: 'enforce' };
      const warn = console.warn, warnings = [];
      try {
         console.warn = (...args) => warnings.push(args);
         expect(taskSettings('audit_narrative', env)).to.include({ modelId: id, maxTokens: 1500, temperature: undefined });
         expect(takesTemperature(id)).to.equal(false);
         expect(priceFor(id)).to.equal(null);
         expect(rpmFor(id)).to.be.greaterThan(0);
         expect(judge.settings(env).mode).to.equal('shadow');
         expect(warnings.filter(args => args.includes(id))).to.have.lengthOf(1);
      } finally { console.warn = warn; }
   });

   it('refuses GPT-OSS overrides and direct model use', () => {
      const id = 'us.openai.gpt-oss-120b';
      expect(taskSettings('smoke_test', { AI_MODEL_LIGHT: id }).modelId).to.equal(ROLES.light);
      expect(judge.settings({ AI_MODEL_JUDGE: id, AI_MODEL_JUDGE_FALLBACK: id }).models).to.deep.equal([]);
      expect(() => takesTemperature(id)).to.throw(/gpt-oss/);
   });
});
