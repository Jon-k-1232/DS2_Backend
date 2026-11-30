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
const openai = { provider: 'openai', ...reasoning, rpm: 60 };
const usd = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite });

// USD per million tokens: us-west-2 standard (us. profile) prices from the AWS
// Price List, checked 2026-11-30. cacheWrite is the 5-minute rate.
// Haiku 5.5's higher rate above 100K input tokens is outside this workload.
const MODELS = {
   // The account quota for Fable is token based (10M tokens per minute).
   'us.anthropic.claude-fable-5-2': { ...claude, price: usd(8.80, 44, 0.22, 11.00), rpm: 300,
      note: 'Requires Bedrock data-retention mode aws_review.' },
   'local.nemotron-super': { provider: 'local', onPrem: true, takesTemperature: true, minOutputTokens: 600,
      price: usd(0, 0, 0, 0), rpm: 30, note: 'Office Nemotron 3 Super via the mini gateway; client names allowed.' },
   'us.anthropic.claude-haiku-5-5': { ...claude, price: usd(0.11, 0.55, 0.011, 0.1375), rpm: 600 },
   'us.anthropic.claude-sonnet-5-5': { ...claude, price: usd(2.20, 11, 0.11, 2.75), rpm: 120 },
   'us.anthropic.claude-opus-5-5': { ...claude, price: usd(4.40, 22, 0.22, 5.50), rpm: 60 },
   'us.openai.gpt-6.2-astra': { ...openai, price: usd(8.80, 44, 0.44, 11.00) },
   'us.openai.gpt-6.2-sol': { ...openai, price: usd(2.20, 11, 0.11, 2.75) }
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
// Owner rule: newest models only. These match anywhere in an ID, so region
// prefixes and ARNs are covered.
const retiredPatterns = [
   // Claude before generation 5, in both the current and the older naming order.
   /anthropic\.claude-(?:(?:haiku|sonnet|opus)-)?[1-4](?!\d)/i,
   /anthropic\.claude-(?:v\d|instant)/i,
   // OpenAI GPT before generation 6.
   /openai\.gpt-[1-5](?!\d)/i
];
const isGptOss = id => /gpt[-_. ]?oss/i.test(id);
const isRetired = id => isGptOss(id) || retiredPatterns.some(pattern => pattern.test(id));
function assertCurrentModel(id) {
   if (isRetired(id)) throw new Error(`Model ${id} is retired: DS2 uses only the newest model versions`);
   return id;
}
const unknown = { ...reasoning, provider: null, price: null, rpm: 60 };
const warned = new Set();
const warnedRetired = new Set();
function modelInfo(id) {
   assertCurrentModel(id);
   if (Object.hasOwn(MODELS, id)) return MODELS[id];
   if (!warned.has(id)) {
      warned.add(id);
      console.warn('[bedrock] Unknown model, using conservative settings and no token price:', id);
   }
   return unknown;
}

function roleModel(role, env) {
   const override = roleEnv[role] && env[roleEnv[role]]?.trim();
   if (!override || !isRetired(override)) return override || ROLES[role];
   // A gpt-oss judge is removed from the review chain. Every other retired
   // override falls back to the pinned model.
   const removed = isGptOss(override) && (role === 'judge' || role === 'judgeFallback');
   const key = `${roleEnv[role]}=${override}`;
   if (!warnedRetired.has(key)) {
      warnedRetired.add(key);
      console.warn(`[bedrock] Ignoring ${key}: the model is retired.`,
         removed ? 'This judge is removed from the review chain.' : `Using ${ROLES[role]}.`);
   }
   return removed ? undefined : ROLES[role];
}

// Report emergency settings once per process, including roles used only on fallback.
// A retired override gets only the roleModel warning, which names the outcome.
for (const [role, key] of Object.entries(roleEnv)) {
   const override = process.env[key]?.trim();
   if (!override) continue;
   const effective = roleModel(role, process.env);
   if (!isRetired(override)) console.warn('[bedrock]', key, 'set. Effective model:', effective);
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
   // Catches a retired ID pinned in ROLES, including a fallback not yet in use.
   for (const id of [modelId, fallbackModelId]) if (id) assertCurrentModel(id);
   if (!modelId && !fallbackModelId) {
      return { modelId, fallbackModelId, maxTokens: TASKS[task].maxTokens, temperature: undefined };
   }
   return { ...settingsForModel(task, modelId || fallbackModelId), fallbackModelId };
}

module.exports = { ROLES, MODELS, TASKS, assertCurrentModel, taskSettings, settingsForModel, priceFor,
   takesTemperature, rpmFor, providerFor, outputBudget, modelTemperature };
