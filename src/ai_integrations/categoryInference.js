const { invokeBedrockClaude } = require('./bedrock');
const { taskSettings } = require('./modelConfig');

const { SYSTEM_PROMPT, categoryPrompt, fewShotBlock, ordinaryWordsForRefs } = require('./trackerPrompts');

const ESCALATE_THRESHOLD = Number(process.env.CATEGORY_ESCALATION_THRESHOLD || 0.75);
const _buildUserPrompt = options => categoryPrompt(options).block.text;
const formatFewShot = ex => fewShotBlock(ex).text;

const _validateSuggestion = (json, refData) => {
   if (!json || typeof json !== 'object') return null;
   const idsValid = ['suggested_general_work_description_id', 'suggested_job_category_id', 'suggested_job_type_id'].every(field => {
      const v = json[field];
      if (v == null) return true;
      if (typeof v !== 'number' || !Number.isInteger(v)) return false;
      const collection =
         field === 'suggested_general_work_description_id'
            ? refData.general_work_descriptions
            : field === 'suggested_job_category_id'
               ? refData.job_categories
               : refData.job_types;
      return Array.isArray(collection) && collection.some(item => (item.id || item.general_work_description_id || item.job_type_id || item.customer_job_category_id) === v);
   });
   if (!idsValid) return null;
   const conf = typeof json.category_confidence === 'number' ? json.category_confidence : 0;
   return {
      suggested_general_work_description_id: json.suggested_general_work_description_id ?? null,
      suggested_job_category_id: json.suggested_job_category_id ?? null,
      suggested_job_type_id: json.suggested_job_type_id ?? null,
      suggested_category_label: json.suggested_category_label || null,
      category_confidence: Math.max(0, Math.min(1, conf)),
      ai_reason: typeof json.ai_reason === 'string' ? json.ai_reason.slice(0, 200) : ''
   };
};

const inferCategorization = async ({
   redactedRow,
   refData,
   fewShots = [],
   customerPatterns = null,
   accountId,
   userId = null,
   timesheetEntryId = null,
   db = null,
   knownNames,
   ordinaryWords = ordinaryWordsForRefs(refData),
   bedrockInvoker = invokeBedrockClaude
}) => {
   const { block } = categoryPrompt({ redactedRow, refData, fewShots, customerPatterns });
   const messages = [{ role: 'user', content: [block] }];

   const first = taskSettings('category_first');
   const escalation = taskSettings('category_escalation');
   const singleModel = first.modelId === escalation.modelId;
   let totalCost = 0;
   let lastError = null;
   let modelUsed = null;

   // A single-model run that got an unusable answer ends after the first call.
   const invalidFirstAnswer = error => ({ suggestion: null, modelUsed: first.modelId, totalCost, escalated: false, error });

   try {
      const firstResult = await bedrockInvoker({
         ...first,
         system: SYSTEM_PROMPT,
         messages,
         accountId,
         userId,
         timesheetEntryId,
         feature: 'category_haiku',
         db,
         knownNames, ordinaryWords
      });
      totalCost += firstResult.cost || 0;
      modelUsed = first.modelId;
      const validated = _validateSuggestion(firstResult.json, refData);
      if (validated && validated.category_confidence >= ESCALATE_THRESHOLD) {
         return { suggestion: validated, modelUsed, totalCost, escalated: false };
      }
      if (singleModel) {
         return validated
            ? { suggestion: validated, modelUsed, totalCost, escalated: false }
            : invalidFirstAnswer('sonnet_returned_invalid_suggestion');
      }
   } catch (err) {
      lastError = err;
      // A second call cannot recover an authorization or validation failure,
      // and the PII guard would refuse the same prompt again.
      const msg = String(err && err.message || '');
      const fatal = ['pii_blocked', 'pii_unchecked'].includes(err.status) ||
         /AccessDeniedException|UnrecognizedClientException|InvalidSignatureException|not authorized|AuthFailure|ResourceNotFoundException|ValidationException/i.test(msg);
      if (fatal) {
         return { suggestion: null, modelUsed: first.modelId, totalCost, escalated: false, error: err.message };
      }
      // The invoker throws on unparseable or truncated output. Those are invalid
      // answers; throttling and other call failures still get the second call.
      if (singleModel && ['malformed', 'truncated'].includes(err.status)) {
         return invalidFirstAnswer(err.message);
      }
   }

   try {
      const escalationResult = await bedrockInvoker({
         ...escalation,
         system: SYSTEM_PROMPT,
         messages,
         accountId,
         userId,
         timesheetEntryId,
         feature: 'category_sonnet',
         db,
         knownNames, ordinaryWords
      });
      totalCost += escalationResult.cost || 0;
      modelUsed = escalation.modelId;
      const validated = _validateSuggestion(escalationResult.json, refData);
      if (validated) {
         return { suggestion: validated, modelUsed, totalCost, escalated: true };
      }
      lastError = lastError || new Error('sonnet_returned_invalid_suggestion');
   } catch (err) {
      lastError = err;
   }

   return {
      suggestion: null,
      modelUsed,
      totalCost,
      escalated: true,
      error: lastError ? lastError.message : 'unknown_error'
   };
};

module.exports = {
   inferCategorization,
   SYSTEM_PROMPT,
   _buildUserPrompt,
   formatFewShot,
   _validateSuggestion,
   ESCALATE_THRESHOLD
};
