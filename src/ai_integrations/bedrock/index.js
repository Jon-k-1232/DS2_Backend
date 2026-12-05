const { externalAiAllowed } = require('../../endpoints/timesheets/tracker-ai-policy');
const metrics = require('../../utils/metrics');
const crypto = require('crypto');
const { BedrockRuntimeClient, InvokeModelCommand, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
const { S3Client } = require('@aws-sdk/client-s3');
const { assertCurrentModel, taskSettings, settingsForModel, takesTemperature, outputBudget, modelTemperature,
   providerFor } = require('../modelConfig');
const { estimateCost } = require('./cost');
const { writeS3Log, writeDbLog } = require('./audit');
const { acquireSlot } = require('./rateLimiter');
const { _stringFallbackRedact } = require('../../utils/comprehend');
const { SYSTEM_PROMPT, judgeSystem, dynamicTextFor } = require('../trackerPrompts');
const { findKnownNames } = require('../../utils/piiGuard');

const REGION = process.env.BEDROCK_REGION || 'us-west-2';
const LLM_LOG_BUCKET = process.env.LLM_LOG_BUCKET || '';
// Off by default: the prompts/responses can contain client PII (names, notes,
// ledger detail). When false we persist only metadata + a content hash to the
// durable S3 log. When explicitly enabled (debugging), content is PII-redacted
// first. The DB log (ai_call_log) never stores raw content regardless.
const LLM_LOG_RAW = String(process.env.LLM_LOG_RAW).toLowerCase() === 'true';

let cachedBedrockClient = null;
let cachedS3Client = null;

const getBedrockClient = () => {
   if (!cachedBedrockClient) {
      cachedBedrockClient = new BedrockRuntimeClient({ region: REGION });
   }
   return cachedBedrockClient;
};

const getS3Client = () => {
   if (!LLM_LOG_BUCKET) return null;
   if (!cachedS3Client) {
      cachedS3Client = new S3Client({ region: REGION });
   }
   return cachedS3Client;
};

const _setClientsForTest = ({ bedrockClient, s3Client } = {}) => {
   cachedBedrockClient = bedrockClient || null;
   cachedS3Client = s3Client || null;
};

const omitsTemperature = id => !takesTemperature(id);

function firstObject(text) {
   for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
      let depth = 0, quoted = false;
      for (let i = start; i < text.length; i++) {
         const c = text[i];
         if (quoted && c === '\\') { i++; continue; }
         if (c === '"') quoted = !quoted;
         if (quoted) continue;
         if (c === '{') depth++;
         if (c === '}' && --depth === 0) {
            try { return JSON.parse(text.slice(start, i + 1)); } catch { break; }
         }
      }
   }
   return null;
}

const _parseAnthropicJson = raw => {
   try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const usage = {
         inputTokens: parsed?.usage?.input_tokens || 0,
         outputTokens: parsed?.usage?.output_tokens || 0,
         cacheReadTokens: parsed?.usage?.cache_read_input_tokens || 0,
         cacheWriteTokens: parsed?.usage?.cache_creation_input_tokens || 0
      };
      if (['max_tokens', 'model_context_window_exceeded'].includes(parsed?.stop_reason)) {
         return { truncated: true, stopReason: parsed.stop_reason, text: '', json: null, ...usage };
      }
      const content = parsed && parsed.content;
      if (!Array.isArray(content)) return null;
      const text = content
         .filter(c => c && c.type === 'text' && typeof c.text === 'string')
         .map(c => c.text)
         .join('\n')
         .trim();
      const json = firstObject(text);
      return { text, json, ...usage };
   } catch (e) {
      return null;
   }
};

const _invokeOnce = async ({ client, modelId, system, messages, maxTokens, temperature }) => {
   const body = JSON.stringify({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: maxTokens,
      temperature,
      system,
      messages
   });
   const response = await client.send(
      new InvokeModelCommand({
         modelId,
         contentType: 'application/json',
         accept: 'application/json',
         body
      })
   );
   const raw = Buffer.from(response.body).toString('utf8');
   return raw;
};

// Normalize the Converse envelope to the text-only shape used by our audit/parser.
async function converseOnce({ client, modelId, system, messages, maxTokens, temperature }) {
   const response = await client.send(new ConverseCommand({
      modelId,
      system: typeof system === 'string' ? [{ text: system }] : system,
      messages: messages.map(({ role, content }) => ({
         role, content: typeof content === 'string' ? [{ text: content }] :
            content.map(block => block.type === 'text' ? { text: block.text } : block)
      })),
      inferenceConfig: { maxTokens, ...(temperature == null ? {} : { temperature }) }
   }), { abortSignal: AbortSignal.timeout(30000) });
   return JSON.stringify({
      stop_reason: response.stopReason,
      content: (response.output?.message?.content || []).filter(b => typeof b.text === 'string')
         .map(({ text }) => ({ type: 'text', text })),
      usage: {
         input_tokens: response.usage?.inputTokens,
         output_tokens: response.usage?.outputTokens,
         cache_read_input_tokens: response.usage?.cacheReadInputTokens,
         cache_creation_input_tokens: response.usage?.cacheWriteInputTokens
      }
   });
}

const _sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Scan all text in an unrecognized block. Tracker templates expose their interpolated text.
const _promptStrings = (value, trustedSystems) => {
   if (typeof value === 'string') return trustedSystems?.includes(value) ? [] : [value];
   if (!value || typeof value !== 'object') return [];
   const dynamic = dynamicTextFor(value);
   if (dynamic !== undefined) return [dynamic];
   return Object.entries(value).filter(([key]) => key !== 'role' && key !== 'type').flatMap(([, v]) => _promptStrings(v, trustedSystems));
};

// Owner rule: client and staff names are never sent to a cloud LLM. Returns why
// a call must be refused, or null when it may be sent.
const _piiRefusal = ({ system, trustedSystem, messages, knownNames, ordinaryWords, piiFree }) => {
   if (!Array.isArray(knownNames)) {
      return piiFree === true ? null : { status: 'pii_unchecked', message: 'pii_unchecked: knownNames or piiFree is required' };
   }
   // Only exact system constants are trusted. The same string in user data is still checked.
   const text = [..._promptStrings(system, [SYSTEM_PROMPT, judgeSystem, trustedSystem]), ..._promptStrings(messages)];
   const count = findKnownNames(text.join('\n'), knownNames, ordinaryWords).length;
   return count ? { status: 'pii_blocked', message: `pii_blocked: ${count} names` } : null;
};

// A refused call is audited as metadata only: no prompt, no names, no hash, no S3 log.
const _refuse = async ({ modelId, accountId, userId, feature, timesheetEntryId, db }, { status, message }) => {
   const requestId = crypto.randomUUID();
   console.warn('[bedrock] Call refused:', feature, message);
   if (db) {
      try {
         await writeDbLog(db, {
            request_id: requestId, account_id: accountId, user_id: userId, timesheet_entry_id: timesheetEntryId,
            provider: 'bedrock', feature, model_id: modelId, input_tokens: 0, output_tokens: 0, cost_usd: 0,
            latency_ms: 0, status, error_message: message
         });
      } catch (e) {
         console.error('[bedrock] DB audit log write failed:', e.message);
      }
   }
   return {
      json: null, text: '', status, error: message, raw: null, latencyMs: 0, inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, requestId, s3LogKey: null
   };
};

const invoke = async (send, {
   modelId,
   system,
   messages,
   maxTokens,
   temperature,
   accountId,
   userId = null,
   feature,
   timesheetEntryId = null,
   db = null,
   knownNames,
   ordinaryWords,
   trustedSystem,
   piiFree = false
}, requireJson = false) => {
   if (!externalAiAllowed(accountId, feature)) return { status: 'disabled', error: 'External AI disabled', cost: 0 };
   assertCurrentModel(modelId);
   const refusal = _piiRefusal({ system, trustedSystem, messages, knownNames, ordinaryWords, piiFree });
   if (refusal) return _refuse({ modelId, accountId, userId, feature, timesheetEntryId, db }, refusal);

   maxTokens = outputBudget(modelId, maxTokens);
   temperature = modelTemperature(modelId, temperature);
   const client = getBedrockClient();
   const requestId = crypto.randomUUID();
   const startedAt = Date.now();
   let raw = null;
   let parsed = null;
   let status = 'ok';
   let errorMessage = null;

   // Token-bucket gate: never exceed configured per-model RPM. Cheap when
   // we're under the limit; backpressures the call when we're at the cap.
   await acquireSlot(modelId);

   try {
      raw = await send({ client, modelId, system, messages, maxTokens, temperature });
   } catch (err) {
      const transient = err && (err.name === 'ThrottlingException' || err.$metadata?.httpStatusCode >= 500);
      if (transient) {
         await _sleep(500 + Math.floor(Math.random() * 250));
         await acquireSlot(modelId);  // re-spend a token on the retry
         try {
            raw = await send({ client, modelId, system, messages, maxTokens, temperature });
         } catch (err2) {
            status = 'error';
            errorMessage = err2.message || String(err2);
         }
      } else {
         status = 'error';
         errorMessage = err.message || String(err);
      }
   }

   const latencyMs = Date.now() - startedAt;
   if (raw) parsed = _parseAnthropicJson(raw);
   if (parsed?.truncated) {
      status = 'truncated';
      errorMessage = `Bedrock response truncated (${parsed.stopReason})`;
   }
   const inputTokens = parsed ? parsed.inputTokens : 0;
   const outputTokens = parsed ? parsed.outputTokens : 0;
   const cacheReadTokens = parsed ? parsed.cacheReadTokens : 0;
   const cacheWriteTokens = parsed ? parsed.cacheWriteTokens : 0;
   // ai_call_log has no cache columns: the cache counts reach it only through cost_usd.
   const costUsd = estimateCost(modelId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens);

   const auditStatus = status === 'ok' && requireJson && !parsed?.json ? 'malformed' : status;
   const dimensions = { model: modelId };
   metrics.emit('bedrock.latencyMs', latencyMs, dimensions, 'Milliseconds');
   metrics.emit('bedrock.costUsd', costUsd, dimensions, 'None');
   if (auditStatus !== 'ok') metrics.emit('bedrock.error', 1, dimensions);

   const promptText = JSON.stringify({ system, messages });
   const auditRecord = {
      request_id: requestId,
      account_id: accountId,
      user_id: userId,
      timesheet_entry_id: timesheetEntryId,
      provider: 'bedrock',
      feature,
      model_id: modelId,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: costUsd,
      latency_ms: latencyMs,
      status: auditStatus,
      error_message: errorMessage,
      created_at: new Date().toISOString(),
      // Content hash + sizes let us correlate/debug without persisting PII.
      prompt_sha256: crypto.createHash('sha256').update(promptText).digest('hex'),
      prompt_chars: promptText.length,
      response_chars: raw ? String(raw).length : 0
   };

   // Only persist raw prompt/response when explicitly enabled, and redact PII first.
   if (LLM_LOG_RAW) {
      auditRecord.raw_response = raw ? _stringFallbackRedact(String(raw)) : raw;
      auditRecord.request = {
         system: system ? _stringFallbackRedact(String(system)) : system,
         messages: _stringFallbackRedact(JSON.stringify(messages)),
         maxTokens,
         temperature
      };
   }

   let s3LogKey = null;
   try {
      const s3Client = getS3Client();
      if (s3Client && LLM_LOG_BUCKET) {
         s3LogKey = await writeS3Log({ s3Client, bucket: LLM_LOG_BUCKET, record: auditRecord });
      }
   } catch (e) {
      // Audit failure must never break the call — surface as console only.
      console.error('[bedrock] S3 audit log write failed:', e.message);
   }

   if (db) {
      try {
         await writeDbLog(db, { ...auditRecord, s3_log_key: s3LogKey });
      } catch (e) {
         console.error('[bedrock] DB audit log write failed:', e.message);
      }
   }

   return {
      json: parsed?.json || null,
      text: parsed?.text || '',
      status,
      error: errorMessage,
      raw,
      latencyMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cost: costUsd,
      requestId,
      s3LogKey
   };
};

const invokeBedrockModel = options => invoke(converseOnce, options);

async function invokeBedrockClaude(options) {
   const nativeClaude = providerFor(options.modelId) === 'anthropic' && takesTemperature(options.modelId);
   const result = await invoke(nativeClaude ? _invokeOnce : converseOnce, options, true);
   if (result.status !== 'ok' || !result.json) {
      throw Object.assign(new Error(result.error || 'no_json_object_in_response'), {
         requestId: result.requestId, latencyMs: result.latencyMs,
         status: result.status === 'ok' ? 'malformed' : result.status
      });
   }
   return result;
}

const smokeTest = async ({ modelId, accountId = null } = {}) => {
   const settings = modelId ? settingsForModel('smoke_test', modelId) : taskSettings('smoke_test');
   // Smoke test must NOT write a DB audit row — accountId would be invalid
   // FK on the accounts table at boot time. Pass db=null unconditionally.
   return invokeBedrockClaude({
      ...settings,
      system: 'Reply with the JSON {"ok":true}.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      accountId,
      feature: 'smoke_test',
      db: null,
      piiFree: true
   });
};

module.exports = {
   invokeBedrockClaude,
   invokeBedrockModel,
   omitsTemperature,
   outputBudget,
   firstObject,
   smokeTest,
   _setClientsForTest,
   _parseAnthropicJson,
   _piiRefusal
};
