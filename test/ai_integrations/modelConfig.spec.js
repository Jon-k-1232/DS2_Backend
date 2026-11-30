const { execFileSync } = require('node:child_process');
const { ROLES, MODELS, TASKS, assertCurrentModel, taskSettings, settingsForModel, priceFor, takesTemperature,
   rpmFor, providerFor, outputBudget, modelTemperature } = require('../../src/ai_integrations/modelConfig');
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
      expect(MODELS[ROLES.onPrem].price).to.deep.equal({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      expect(TASKS.customer_tiebreak).to.deep.equal({ role: 'onPrem', maxTokens: 600, temperature: 0 });
      const cloud = ROLES.primary;
      const env = { AI_MODEL_PRIMARY: cloud, AI_MODEL_LIGHT: cloud, AI_MODEL_ONPREM: cloud, AI_MODEL_ON_PREM: cloud };
      expect(taskSettings('customer_tiebreak', env)).to.deep.equal({
         modelId: 'local.nemotron-super', fallbackModelId: undefined, maxTokens: 600, temperature: 0 });
      expect(Object.entries(MODELS).filter(([, model]) => model.onPrem).map(([id]) => id)).to.deep.equal([ROLES.onPrem]);
   });

   it('gives every catalog model all four token prices', () => {
      for (const [id, { price }] of Object.entries(MODELS)) {
         expect(price, id).to.have.all.keys('input', 'output', 'cacheRead', 'cacheWrite');
         for (const rate of Object.values(price)) expect(Number.isFinite(rate), id).to.equal(true);
      }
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
      expect(() => takesTemperature(id)).to.throw(/gpt-oss.*is retired/);
   });
});

describe('Newest models only', () => {
   // Stated independently of the guard, so a weakened guard cannot pass itself.
   const current = ['local.nemotron-super', 'us.anthropic.claude-fable-5-2', 'us.anthropic.claude-haiku-5-5',
      'us.anthropic.claude-sonnet-5-5', 'us.anthropic.claude-opus-5-5', 'us.openai.gpt-6.2-astra',
      'us.openai.gpt-6.2-sol'];
   const retired = [
      'us.anthropic.claude-haiku-3-5-20241022-v1:0', 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'anthropic.claude-haiku-4-5-20251001-v1:0', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'anthropic.claude-sonnet-4-5-20250929-v1:0', 'global.anthropic.claude-opus-4-1',
      'anthropic.claude-3-5-sonnet-20241022-v2:0', 'anthropic.claude-3-haiku-20240307-v1:0',
      'anthropic.claude-v2:1', 'anthropic.claude-instant-v1', 'openai.gpt-4o', 'us.openai.gpt-5.5',
      'openai.gpt-oss-120b'
   ];
   const message = id => `Model ${id} is retired: DS2 uses only the newest model versions`;
   const judges = ['judge', 'judgeFallback'];
   const withWarnings = run => {
      const warn = console.warn, warnings = [];
      try {
         console.warn = (...args) => warnings.push(args.join(' '));
         run();
      } finally { console.warn = warn; }
      return warnings;
   };

   it('pins every role and catalogs only current models', () => {
      expect(Object.keys(MODELS)).to.have.members(current);
      for (const id of [...Object.values(ROLES), ...Object.keys(MODELS)]) {
         expect(MODELS).to.have.property(id);
         expect(assertCurrentModel(id)).to.equal(id);
         expect(MODELS[id]).not.to.have.property('retired');
      }
   });

   it('leaves no retired ID usable', () => {
      for (const id of retired) {
         expect(MODELS).not.to.have.property(id);
         for (const use of [assertCurrentModel, priceFor, takesTemperature, rpmFor, providerFor, outputBudget,
            modelTemperature, modelId => settingsForModel('smoke_test', modelId)]) {
            expect(() => use(id), id).to.throw(message(id));
         }
      }
   });

   it('allows later generations', () => {
      for (const id of ['us.anthropic.claude-opus-10', 'anthropic.claude-sonnet-6', 'us.openai.gpt-7',
         'openai.gpt-10']) {
         expect(assertCurrentModel(id)).to.equal(id);
      }
   });

   it('refuses a retired ID pinned in ROLES, including a fallback', () => {
      for (const role of ['light', 'lightFallback']) {
         const original = ROLES[role];
         try {
            ROLES[role] = retired[0];
            expect(() => taskSettings('description_check', {})).to.throw(message(retired[0]));
         } finally { ROLES[role] = original; }
      }
   });

   it('ignores a retired override with one warning and uses the pinned model', () => {
      const id = 'us.anthropic.claude-opus-4-8';
      const warnings = withWarnings(() => {
         for (let i = 0; i < 2; i++) {
            expect(taskSettings('smoke_test', { AI_MODEL_LIGHT: id }).modelId).to.equal(ROLES.light);
         }
      });
      expect(warnings.filter(line => line.includes(id))).to.have.lengthOf(1);
   });

   it('warns once per retired override set before startup', () => {
      const overrides = {
         AI_MODEL_LIGHT: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
         AI_MODEL_JUDGE: 'us.openai.gpt-oss-120b'
      };
      // A fresh process, so the override is present when the module first loads.
      const script = `
         const warnings = [];
         console.warn = (...args) => warnings.push(args.join(' '));
         const { TASKS, taskSettings } = require(${JSON.stringify(require.resolve('../../src/ai_integrations/modelConfig'))});
         const models = [];
         for (let i = 0; i < 2; i++) {
            for (const task of Object.keys(TASKS)) taskSettings(task);
            models.push(taskSettings('smoke_test').modelId, taskSettings('judge').modelId);
         }
         process.stdout.write(JSON.stringify({ warnings, models }));
      `;
      const { warnings, models } = JSON.parse(execFileSync(process.execPath, ['-e', script],
         { env: overrides, encoding: 'utf8' }));
      // The removed judge leaves the judge task on its fallback.
      expect(models).to.deep.equal([ROLES.light, ROLES.judgeFallback, ROLES.light, ROLES.judgeFallback]);
      expect(warnings).to.have.members([
         `[bedrock] Ignoring AI_MODEL_LIGHT=${overrides.AI_MODEL_LIGHT}: the model is retired. Using ${ROLES.light}.`,
         `[bedrock] Ignoring AI_MODEL_JUDGE=${overrides.AI_MODEL_JUDGE}: the model is retired. ` +
            'This judge is removed from the review chain.'
      ]);
   });

   it('uses the pinned judges for retired Claude or GPT judge overrides', () => {
      const env = { AI_MODEL_JUDGE: 'openai.gpt-5', AI_MODEL_JUDGE_FALLBACK: 'anthropic.claude-sonnet-4-6' };
      withWarnings(() => expect(judge.settings(env).models).to.deep.equal(judges.map(role => ROLES[role])));
   });
});
