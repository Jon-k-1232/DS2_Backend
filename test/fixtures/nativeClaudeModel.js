// A test-only catalog entry for behaviour no current model has: an Anthropic
// model that takes temperature (InvokeModel path) with no output-token floor.
const { MODELS } = require('../../src/ai_integrations/modelConfig');

const NATIVE_ID = 'test.anthropic.claude-native';
const addNativeModel = () => {
   MODELS[NATIVE_ID] = { provider: 'anthropic', takesTemperature: true, minOutputTokens: 1,
      price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, rpm: 600 };
};
const removeNativeModel = () => { delete MODELS[NATIVE_ID]; };

module.exports = { NATIVE_ID, addNativeModel, removeNativeModel };
