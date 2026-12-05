const { ComprehendClient, DetectPiiEntitiesCommand } = require('@aws-sdk/client-comprehend');
const { instructionWords } = require('../ai_integrations/trackerPrompts');
const { isEligibleName } = require('./piiGuard');

const { externalAiAllowed } = require('../endpoints/timesheets/tracker-ai-policy');

const REGION = process.env.BEDROCK_REGION || process.env.AWS_REGION || 'us-west-2';
const REDACTED_ENTITY_TYPES = new Set([
   'NAME',
   'EMAIL',
   'PHONE',
   'ADDRESS',
   'SSN',
   'BANK_ACCOUNT_NUMBER',
   'BANK_ROUTING',
   'CREDIT_DEBIT_NUMBER',
   'CREDIT_DEBIT_CVV',
   'CREDIT_DEBIT_EXPIRY',
   'PIN',
   'DRIVER_ID',
   'PASSPORT_NUMBER',
   'IP_ADDRESS'
]);

let cachedClient = null;
const getClient = () => {
   if (!cachedClient) cachedClient = new ComprehendClient({ region: REGION });
   return cachedClient;
};

const _setClientForTest = client => {
   cachedClient = client;
};

const _stringFallbackRedact = (text, knownNames = [], onNameReplace, ordinaryWords = instructionWords) => {
   if (!text) return text;
   let out = text;
   // A surname replaced first would leave the given name of a known full name in the prompt.
   const names = [...new Set(knownNames)].filter(isEligibleName);
   for (const name of names.sort((a, b) => b.length - a.length)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // A single name part can also occur inside an unrelated word (e.g. Li in billing).
      const pattern = `(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`;
      const requiresCapital = ordinaryWords.has(name.toLowerCase());
      out = out.replace(new RegExp(pattern, 'giu'), match => {
         if (requiresCapital && !/^\p{Lu}/u.test(match)) return match;
         if (onNameReplace) onNameReplace(match);
         return '[REDACTED_NAME]';
      });
   }
   out = out.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[REDACTED_EMAIL]');
   out = out.replace(/(\+?\d{1,3}[\s.-]?)?(\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}/g, '[REDACTED_PHONE]');
   out = out.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]');
   out = out.replace(/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_CARD]');
   return out;
};

const detectAndRedact = async (text, { accountId, knownNames = [], ordinaryWords, languageCode = 'en' } = {}) => {
   if (!text || typeof text !== 'string') return { redacted: text, entities: [], usedComprehend: false };
   if (!externalAiAllowed(accountId)) {
      return { redacted: _stringFallbackRedact(text, knownNames, undefined, ordinaryWords), entities: [], usedComprehend: false };
   }
   try {
      const client = getClient();
      const result = await client.send(
         new DetectPiiEntitiesCommand({ Text: text, LanguageCode: languageCode })
      );
      const entities = (result && result.Entities) || [];
      let redacted = text;
      const sortedEntities = [...entities].sort((a, b) => b.BeginOffset - a.BeginOffset);
      for (const entity of sortedEntities) {
         if (!entity.Type || !REDACTED_ENTITY_TYPES.has(entity.Type)) continue;
         const before = redacted.slice(0, entity.BeginOffset);
         const after = redacted.slice(entity.EndOffset);
         redacted = `${before}[REDACTED_${entity.Type}]${after}`;
      }
      redacted = _stringFallbackRedact(redacted, knownNames, undefined, ordinaryWords);
      return { redacted, entities, usedComprehend: true };
   } catch (e) {
      const fallback = _stringFallbackRedact(text, knownNames, undefined, ordinaryWords);
      return { redacted: fallback, entities: [], usedComprehend: false, error: e.message };
   }
};

module.exports = { detectAndRedact, _setClientForTest, _stringFallbackRedact, REDACTED_ENTITY_TYPES };
