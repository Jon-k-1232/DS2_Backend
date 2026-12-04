'use strict';

const { performance } = require('node:perf_hooks');
const { setImmediate } = require('node:timers/promises');

const { currentSignal, checkCancelled } = require('./readCancellation');

const CPU_BUDGET_MS = 4;

// The pure calculators also serve synchronous callers. Requests drive the same
// steps with a time budget and return to the poll phase between busy batches.
function finish(steps) {
   let step;
   do { step = steps.next(); } while (!step.done);
   return step.value;
}

async function runBatches(steps) {
   const signal = currentSignal();
   checkCancelled(signal);
   let deadline = performance.now() + CPU_BUDGET_MS;
   for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      if (performance.now() >= deadline) {
         await setImmediate();
         checkCancelled(signal);
         deadline = performance.now() + CPU_BUDGET_MS;
      }
   }
}

function readCheckpoint() {
   const signal = currentSignal();
   if (!signal) return null;
   let deadline = performance.now() + CPU_BUDGET_MS;
   return async () => {
      if (performance.now() >= deadline) {
         await setImmediate();
         deadline = performance.now() + CPU_BUDGET_MS;
      }
      checkCancelled(signal);
   };
}

function mapReadRows(rows, project, batchSize) {
   return currentSignal() ? runBatches(mapRows(rows, project, batchSize)) : rows.map(project);
}

function* mapRows(rows, project, batchSize = 128) {
   const result = new Array(rows.length);
   for (let i = 0; i < rows.length; i++) {
      result[i] = project(rows[i], i);
      if ((i + 1) % batchSize === 0) yield;
   }
   return result;
}

function* filterRows(rows, keep) {
   const result = [];
   for (let i = 0; i < rows.length; i++) {
      if (keep(rows[i])) result.push(rows[i]);
      if (i % 128 === 127) yield;
   }
   return result;
}

module.exports = { finish, runBatches, mapRows, filterRows, readCheckpoint, mapReadRows };
