const { estimateCost, isKnownModel } = require('../../../src/ai_integrations/bedrock/cost');

describe('bedrock cost', () => {
   it('returns null for an unknown model', () => {
      expect(estimateCost('claude-unknown-9000', 100, 100)).to.equal(null);
   });

   // USD per 1M tokens: input, output, cache read, cache write (5-minute).
   for (const [id, rates] of [
      ['us.anthropic.claude-fable-5-2', [8.80, 44, 0.22, 11.00]],
      ['us.anthropic.claude-haiku-5-5', [0.11, 0.55, 0.011, 0.1375]],
      ['us.anthropic.claude-sonnet-5-5', [2.20, 11, 0.11, 2.75]],
      ['us.anthropic.claude-opus-5-5', [4.40, 22, 0.22, 5.50]],
      ['us.openai.gpt-6.2-astra', [8.80, 44, 0.44, 11.00]],
      ['us.openai.gpt-6.2-sol', [2.20, 11, 0.11, 2.75]],
      ['local.nemotron-super', [0, 0, 0, 0]]
   ]) {
      it(`prices each token kind of ${id}`, () => {
         rates.forEach((rate, kind) => {
            const tokens = [0, 0, 0, 0];
            tokens[kind] = 1e6;
            expect(estimateCost(id, ...tokens), `kind ${kind}`).to.equal(rate);
         });
      });
   }

   it('adds input, output, cache read and cache write', () => {
      expect(estimateCost('us.openai.gpt-6.2-astra', 2, 100, 1000, 5000)).to.equal(0.059858);
      expect(estimateCost('us.openai.gpt-6.2-sol', 2, 100, 1000, 5000)).to.equal(0.014964);
   });

   it('treats omitted cache counts as zero', () => {
      expect(estimateCost('us.anthropic.claude-haiku-5-5', 1e6, 1e6)).to.equal(0.66);
      expect(estimateCost('us.anthropic.claude-fable-5-2', 1e6, 1e6)).to.equal(52.8);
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
