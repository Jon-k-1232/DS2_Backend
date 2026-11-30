const { MODELS, priceFor } = require('../modelConfig');

const isKnownModel = id => Object.hasOwn(MODELS, id);
const PRICE_PER_MILLION_TOKENS = Object.fromEntries(Object.entries(MODELS).map(([id, model]) => [id, model.price]));

const warnedUnpriced = new Set();
// Bedrock counts cached prompt tokens apart from inputTokens, so all four add up.
const estimateCost = (modelId, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0) => {
   const price = priceFor(modelId);
   if (!price) {
      // The catalog already warns for unknown IDs.
      if (isKnownModel(modelId) && !warnedUnpriced.has(modelId)) {
         warnedUnpriced.add(modelId);
         console.warn('[bedrock] No token price configured for', modelId);
      }
      return null;
   }
   const part = (tokens, rate) => (tokens / 1_000_000) * rate;
   const total = part(inputTokens, price.input) + part(outputTokens, price.output) +
      part(cacheReadTokens, price.cacheRead) + part(cacheWriteTokens, price.cacheWrite);
   return Number(total.toFixed(6));
};

module.exports = { estimateCost, isKnownModel, PRICE_PER_MILLION_TOKENS };
