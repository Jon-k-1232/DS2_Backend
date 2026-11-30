const { rpmFor } = require('../modelConfig');

class TokenBucket {
   constructor({ ratePerSecond, burst }) {
      this.ratePerSecond = ratePerSecond;
      this.burst = burst;
      this.tokens = burst;
      this.lastRefill = Date.now();
      this.queue = [];
   }
   _refill() {
      const now = Date.now();
      const elapsed = (now - this.lastRefill) / 1000;
      this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSecond);
      this.lastRefill = now;
   }
   async acquire() {
      this._refill();
      if (this.tokens >= 1) {
         this.tokens -= 1;
         return;
      }
      const waitMs = Math.max(50, ((1 - this.tokens) / this.ratePerSecond) * 1000);
      await new Promise(r => setTimeout(r, waitMs));
      return this.acquire();
   }
}

// One process-local bucket per Bedrock model ID, shared across tasks.
const buckets = new Map();
const acquireSlot = async modelId => {
   if (!buckets.has(modelId)) {
      const ratePerSecond = rpmFor(modelId) / 60;
      buckets.set(modelId, new TokenBucket({ ratePerSecond, burst: Math.max(2, Math.floor(ratePerSecond)) }));
   }
   await buckets.get(modelId).acquire();
};

const _resetForTest = () => buckets.clear();

module.exports = { acquireSlot, _resetForTest, TokenBucket };
