const { MODELS, priceFor } = require('../modelConfig');

const isKnownModel = id => Object.hasOwn(MODELS, id);
const PRICE_PER_MILLION_TOKENS = Object.fromEntries(Object.entries(MODELS).map(([id, model]) => [id, model.price]));

const warnedUnpriced = new Set();
const estimateCost = (modelId, inputTokens = 0, outputTokens = 0) => {
   const price = priceFor(modelId);
   if (!price) {
      // The catalog already warns for unknown IDs.
      if (isKnownModel(modelId) && !warnedUnpriced.has(modelId)) {
         warnedUnpriced.add(modelId);
         console.warn('[bedrock] No token price configured for', modelId);
      }
      return null;
   }
   const inCost = (inputTokens / 1_000_000) * price.input;
   const outCost = (outputTokens / 1_000_000) * price.output;
   return Number((inCost + outCost).toFixed(6));
};

module.exports = { estimateCost, isKnownModel, PRICE_PER_MILLION_TOKENS };
