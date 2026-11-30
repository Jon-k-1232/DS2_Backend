// Change a role here to swap every task that uses it.
const ROLES = {
   primary: 'us.anthropic.claude-fable-5-2',
   judge: 'us.openai.gpt-6.2-astra',
   judgeFallback: 'us.openai.gpt-6.2-sol',
   light: 'us.anthropic.claude-haiku-5-5',
   lightFallback: 'us.anthropic.claude-sonnet-5-5',
   // The office LLM. The only role that may receive client or staff names, so it
   // has no environment override: it can never be pointed at a cloud model.
   onPrem: 'local.nemotron-super'
};

const reasoning = { takesTemperature: false, minOutputTokens: 1500 };
const claude = { provider: 'anthropic', ...reasoning };
const openai = { provider: 'openai', ...reasoning, price: null, rpm: 60 };
const legacyClaude = { provider: 'anthropic', takesTemperature: true, minOutputTokens: 1 };
const legacyHaiku = { ...legacyClaude, price: { input: 0.80, output: 4 }, rpm: 600 };
const legacySonnet = { ...legacyClaude, price: { input: 3, output: 15 }, rpm: 120 };

// USD per million tokens. Claude 5.x uses list prices for our short prompts.
// Haiku 5.5's higher rate above 100K input tokens is outside this workload.
const MODELS = {
   // The account quota for Fable is token based (10M tokens per minute).
   'us.anthropic.claude-fable-5-2': { ...claude, price: { input: 8, output: 40 }, rpm: 300,
      note: 'Requires Bedrock data-retention mode aws_review.' },
   'local.nemotron-super': { provider: 'local', onPrem: true, takesTemperature: true, minOutputTokens: 600,
      price: { input: 0, output: 0 }, rpm: 30, note: 'Office Nemotron 3 Super via the mini gateway; client names allowed.' },
   'us.anthropic.claude-haiku-5-5': { ...claude, price: { input: 0.10, output: 0.50 }, rpm: 600 },
   'us.anthropic.claude-sonnet-5-5': { ...claude, price: { input: 2, output: 10 }, rpm: 120 },
   'us.anthropic.claude-opus-5-5': { ...claude, price: { input: 4, output: 20 }, rpm: 60 },
   'us.openai.gpt-6.2-astra': openai,
   'us.openai.gpt-6.2-sol': openai,
   'us.anthropic.claude-haiku-3-5-20241022-v1:0': legacyHaiku,
   'us.anthropic.claude-haiku-4-5-20251001-v1:0': legacyHaiku,
   'anthropic.claude-haiku-4-5-20251001-v1:0': legacyHaiku,
   'us.anthropic.claude-sonnet-4-5-20250929-v1:0': legacySonnet,
   'anthropic.claude-sonnet-4-5-20250929-v1:0': legacySonnet
};

const TASKS = {
   category_first: { role: 'primary', maxTokens: 400 },
   category_escalation: { role: 'primary', maxTokens: 400 },
   customer_tiebreak: { role: 'onPrem', maxTokens: 600, temperature: 0 },
   audit_narrative: { role: 'primary', fallbackRole: 'light', maxTokens: 900, temperature: 0.1 },
   description_check: { role: 'light', fallbackRole: 'lightFallback', maxTokens: 256, tokensPerRow: 180 },
   judge: { role: 'judge', fallbackRole: 'judgeFallback', maxTokens: 1500 },
   smoke_test: { role: 'light', maxTokens: 32 }
};

const roleEnv = {
   primary: 'AI_MODEL_PRIMARY',
   judge: 'AI_MODEL_JUDGE',
   judgeFallback: 'AI_MODEL_JUDGE_FALLBACK',
   light: 'AI_MODEL_LIGHT',
   lightFallback: 'AI_MODEL_LIGHT_FALLBACK'
};
const forbidden = id => /gpt[-_. ]?oss/i.test(id);
const unknown = { ...reasoning, provider: null, price: null, rpm: 60 };
const warned = new Set();
function modelInfo(id) {
   if (forbidden(id)) throw new Error('Bedrock gpt-oss models are disabled');
   if (Object.hasOwn(MODELS, id)) return MODELS[id];
   if (!warned.has(id)) {
      warned.add(id);
      console.warn('[bedrock] Unknown model, using conservative settings and no token price:', id);
   }
   return unknown;
}

function roleModel(role, env) {
   const override = roleEnv[role] && env[roleEnv[role]]?.trim();
   // A disallowed judge is removed from the review chain. The description
   // check historically ignores such an override and uses its pinned model.
   if (forbidden(override)) {
      return role === 'judge' || role === 'judgeFallback' ? undefined : ROLES[role];
   }
   return override || ROLES[role];
}

// Report emergency settings once per process, including roles used only on fallback.
for (const [role, key] of Object.entries(roleEnv)) {
   if (process.env[key]?.trim()) {
      console.warn('[bedrock]', key, 'set. Effective model:', roleModel(role, process.env));
   }
}

const priceFor = id => modelInfo(id).price;
const takesTemperature = id => modelInfo(id).takesTemperature;
const rpmFor = id => modelInfo(id).rpm;
const providerFor = id => modelInfo(id).provider;
// Preserve the public Bedrock invokers' defaults for callers without explicit settings.
const outputBudget = (id, base = 1024) => Math.max(base, modelInfo(id).minOutputTokens);
const modelTemperature = (id, requested = 0) => takesTemperature(id) ? requested : undefined;

function settingsForModel(task, modelId, rowCount = 0) {
   const { maxTokens, tokensPerRow = 0, temperature } = TASKS[task];
   return {
      modelId,
      maxTokens: outputBudget(modelId, maxTokens) + rowCount * tokensPerRow,
      temperature: modelTemperature(modelId, temperature)
   };
}

function taskSettings(task, env = process.env) {
   const { role, fallbackRole } = TASKS[task];
   const modelId = roleModel(role, env);
   const fallbackModelId = fallbackRole && roleModel(fallbackRole, env);
   if (!modelId && !fallbackModelId) {
      return { modelId, fallbackModelId, maxTokens: TASKS[task].maxTokens, temperature: undefined };
   }
   return { ...settingsForModel(task, modelId || fallbackModelId), fallbackModelId };
}

module.exports = { ROLES, MODELS, TASKS, taskSettings, settingsForModel, priceFor, takesTemperature,
   rpmFor, providerFor, outputBudget, modelTemperature };
