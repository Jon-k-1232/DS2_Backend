const { estimateCost, isKnownModel } = require('../../../src/ai_integrations/bedrock/cost');

describe('bedrock cost', () => {
   it('returns null for an unknown model', () => {
      expect(estimateCost('claude-unknown-9000', 100, 100)).to.equal(null);
   });

   it('computes Claude 5.5 costs at list price', () => {
      expect(estimateCost('us.anthropic.claude-haiku-5-5', 1e6, 1e6)).to.equal(0.6);
      expect(estimateCost('us.anthropic.claude-sonnet-5-5', 1e6, 1e6)).to.equal(12);
      expect(estimateCost('us.anthropic.claude-opus-5-5', 1e6, 1e6)).to.equal(24);
   });

   it('computes Fable 5.2 cost at list price', () => {
      expect(estimateCost('us.anthropic.claude-fable-5-2', 1e6, 1e6)).to.equal(48);
   });

   it('keeps costs unknown for supported models without prices', () => {
      for (const id of ['us.openai.gpt-6.2-astra', 'us.openai.gpt-6.2-sol']) {
         expect(isKnownModel(id)).to.equal(true);
         expect(estimateCost(id, 100, 100)).to.equal(null);
      }
   });

   it('handles zero token counts', () => {
      expect(estimateCost('us.anthropic.claude-haiku-5-5', 0, 0)).to.equal(0);
   });

   it('isKnownModel returns true for supported models', () => {
      expect(isKnownModel('us.anthropic.claude-sonnet-5-5')).to.equal(true);
      expect(isKnownModel('made-up-model')).to.equal(false);
   });

   it('has no price for a retired model and refuses to estimate one', () => {
      const id = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
      expect(isKnownModel(id)).to.equal(false);
      expect(() => estimateCost(id, 1, 1)).to.throw(/is retired/);
   });

   it('rounds output to 6 decimals', () => {
      const result = estimateCost('us.anthropic.claude-haiku-5-5', 1, 1);
      expect(result).to.equal(0.000001);
   });
});
