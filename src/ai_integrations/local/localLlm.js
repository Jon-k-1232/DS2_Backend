const { externalAiAllowed } = require('../../endpoints/timesheets/tracker-ai-policy');
// OpenAI-compatible client for the office's on-prem LLM. Prompts sent here may
// name clients and staff, so prompt and response text is never logged or stored:
// no S3 LLM log, and ai_call_log gets metadata only. Never falls back to a cloud
// model.
const crypto = require('crypto');
const { firstObject } = require('../bedrock');
const { writeDbLog } = require('../bedrock/audit');
const { acquireSlot } = require('../bedrock/rateLimiter');
const { outputBudget, modelTemperature } = require('../modelConfig');

const TIMEOUT_MS = 30000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const BUSY_STATUSES = [429, 503];
// Only known names are recorded, so the header can never carry text into logs.
const UPSTREAMS = ['nemotron', 'gemma'];

// Reasoning can arrive inline, sometimes without the opening tag.
const _answerText = content => String(content || '').replace(/^[\s\S]*<\/think>/i, '').replace(/<think>[\s\S]*$/i, '').trim();

const _toMessages = (system, messages) => [
   { role: 'system', content: system },
   ...messages.map(({ role, content }) => ({
      role, content: typeof content === 'string' ? content : content.map(block => block.text).join('\n')
   }))
];

// Node's timer rules: a delay below 1, above the 32-bit maximum or not a number
// becomes 1 ms. Fractions are dropped so the timer and the header agree.
const _timerDelay = ms => (ms >= 1 && ms <= MAX_TIMER_MS ? Math.trunc(ms) : 1);

// Error text is fixed wording plus codes: a response body or parser message could
// echo names.
async function _post({ url, token, body, timeoutMs }) {
   const delayMs = _timerDelay(timeoutMs);
   const controller = new AbortController();
   const timer = setTimeout(() => controller.abort(), delayMs);
   let upstream = null;
   try {
      const response = await fetch(`${url.replace(/\/+$/, '')}/v1/chat/completions`, {
         method: 'POST',
         // The gateway splits this budget between its primary and fallback models.
         headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
            'X-Timeout-Ms': String(delayMs) },
         body: JSON.stringify(body),
         // Names and the token must not follow a redirect to another host.
         redirect: 'error',
         signal: controller.signal
      });
      const named = response.headers?.get('x-upstream');
      if (UPSTREAMS.includes(named)) upstream = named;
      if (!response.ok) {
         return { status: BUSY_STATUSES.includes(response.status) ? 'busy' : 'error', error: `Local LLM HTTP ${response.status}`, upstream };
      }
      return { status: 'ok', data: await response.json(), upstream };
   } catch (err) {
      if (controller.signal.aborted) return { status: 'timeout', error: 'Local LLM request timed out', upstream };
      const code = err.cause?.code;
      return { status: 'error', error: code ? `Local LLM request failed (${code})` : 'Local LLM request failed', upstream };
   } finally {
      clearTimeout(timer);
   }
}

/**
 * Same options and result shape as the Bedrock invoker, but never throws for a
 * failed call. status: ok | disabled | error | timeout | busy | truncated | malformed.
 * Anything but ok has json null.
 */
const invokeLocalLlm = async ({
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
   timeoutMs = TIMEOUT_MS
}) => {
   if (!externalAiAllowed(accountId)) return { status: 'disabled', error: 'Tracker AI disabled', cost: 0 };
   const url = process.env.LOCAL_LLM_URL?.trim();
   const token = process.env.LOCAL_LLM_TOKEN?.trim();
   const requestId = crypto.randomUUID();
   let outcome = { status: 'disabled', error: 'Local LLM is not configured' };
   let latencyMs = 0;

   if (url && token) {
      await acquireSlot(modelId);
      const startedAt = Date.now();
      outcome = await _post({
         url, token, timeoutMs,
         body: {
            model: modelId.replace(/^local\./, ''),
            messages: _toMessages(system, messages),
            temperature: modelTemperature(modelId, temperature),
            max_tokens: outputBudget(modelId, maxTokens)
         }
      });
      latencyMs = Date.now() - startedAt;
   }

   let { status, error = null, upstream = null } = outcome;
   if (upstream) console.log(`[local-llm] request ${requestId} served by upstream ${upstream}`);
   const usage = outcome.data?.usage || {};
   const inputTokens = Number(usage.prompt_tokens) || 0;
   const outputTokens = Number(usage.completion_tokens) || 0;
   let text = '';
   let json = null;
   if (status === 'ok') {
      const choice = outcome.data?.choices?.[0];
      if (choice?.finish_reason === 'length') {
         status = 'truncated';
         error = 'Local LLM response truncated';
      } else {
         text = _answerText(choice?.message?.content);
         json = firstObject(text);
         if (!json) {
            status = 'malformed';
            error = 'no_json_object_in_response';
         }
      }
   }

   if (db) {
      try {
         await writeDbLog(db, {
            request_id: requestId,
            account_id: accountId,
            user_id: userId,
            timesheet_entry_id: timesheetEntryId,
            provider: 'local',
            feature,
            model_id: modelId,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cost_usd: 0,
            latency_ms: latencyMs,
            status,
            error_message: error
         });
      } catch (e) {
         console.error('[local-llm] DB audit log write failed:', e.message);
      }
   }

   return { json, text, status, error, raw: null, latencyMs, latency: latencyMs, usage, inputTokens, outputTokens,
      cost: 0, requestId, s3LogKey: null, upstream };
};

module.exports = { invokeLocalLlm, TIMEOUT_MS };
