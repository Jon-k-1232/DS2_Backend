'use strict';
// DEBUG_TIMING=1 logs durations. Measurement scripts may install their own onPhase callback.
// With neither enabled the helpers skip the clock. Hook errors never affect the caller.
const { performance } = require('perf_hooks');

const hooks = {
   onPhase: process.env.DEBUG_TIMING === '1'
      ? ({ name, ms }) => console.log(`[timing] ${name} ${ms.toFixed(1)} ms`)
      : null
};

/** A token for end(), or null when no hook is set. `info`: counts only (never client data). */
function begin(name, info) {
   return typeof hooks.onPhase === 'function' ? { name, info, start: performance.now() } : null;
}

function end(token) {
   if (!token) return;
   const cb = hooks.onPhase;
   if (typeof cb !== 'function') return;
   try { cb({ name: token.name, start: token.start, ms: performance.now() - token.start, info: token.info }); } catch (_) { /* never affects the caller */ }
}

/** Runs `fn` (sync or async) and reports how long its promise took to settle, success or failure. */
async function timed(name, fn, info) {
   const token = begin(name, info);
   try { return await fn(); } finally { end(token); }
}

module.exports = { hooks, begin, end, timed };
