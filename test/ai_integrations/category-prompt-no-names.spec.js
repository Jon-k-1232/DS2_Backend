const { expect } = require('chai');
const { SYSTEM_PROMPT } = require('../../src/ai_integrations/categoryInference');

// Trello #52: the fixed categorization prompt is sent to Bedrock on every call and
// must not carry staff (or any person's) names; notes arrive redacted.
describe('categorization system prompt', () => {
   const prompt = Array.isArray(SYSTEM_PROMPT) ? SYSTEM_PROMPT.join('\n') : String(SYSTEM_PROMPT);
   it('describes internal staff by role, not by name', () => {
      expect(prompt).to.include('internal billing or admin staff');
      expect(prompt).not.to.match(/staff \([A-Z][a-z]+,/);
      expect(prompt).not.to.match(/(Meeting|Conference) with [A-Z]/);
   });
});
