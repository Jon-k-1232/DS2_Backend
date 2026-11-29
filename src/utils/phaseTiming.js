'use strict';
// Optional per-phase timing for measurement scripts (scripts/perf/compare-prebill.js). `hooks.onPhase` is null in
// the server, and then every helper below only runs the wrapped work: no clock is read, nothing is recorded, and
// the work's result or error passes through unchanged. A script may set `hooks.onPhase = ({ name, start, ms, info })
// => ...` around calls it measures; a hook that throws is ignored, so a measurement can never change a response.
const { performance } = require('perf_hooks');

const hooks = { onPhase: null };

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
