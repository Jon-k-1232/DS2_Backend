'use strict';

const enabled = () => process.env.METRICS_EMF === 'on';

// Publish the undimensioned series too. CloudWatch does not implicitly aggregate
// custom metrics across dimensions. Never attach request data to an EMF event.
function emit(name, value = 1, dimensions = {}, unit = 'Count', properties = {}) {
   if (!enabled() || !Number.isFinite(value)) return;
   try {
      const keys = Object.keys(dimensions);
      const sets = keys.length ? [[], keys] : [[]];
      if (name === 'judge.verdict') sets.push(['verdict']);
      // Node's console ignores asynchronous stdout errors (e.g. a closed pipe).
      console.log(JSON.stringify({
         _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{
            Namespace: 'DS2/AI', Dimensions: sets, Metrics: [{ Name: name, Unit: unit }]
         }] },
         ...dimensions, ...properties, [name]: value
      }));
   } catch {
      // Observability must never change a posting, review or model result.
   }
}

function afterCommit(db, fn) {
   if (!enabled()) return;
   // Knex exposes only this handle's completion promise. Supply the outer
   // transaction when available. A nested handle resolves on savepoint release.
   if (db.isTransaction && db.executionPromise) db.executionPromise.then(fn).catch(() => {});
   else fn();
}

function outcome(db, metric, dimensions, judge) {
   afterCommit(db, () => {
      if (metric) emit(metric, 1, dimensions);
      // CloudWatch drops an EMF event whose dimension value is missing, so never send undefined.
      if (judge) emit('judge.verdict', 1, { verdict: judge.error ? 'unavailable' : (judge.verdict || 'unavailable'), mode: judge.mode || 'unknown' });
   });
}

module.exports = { enabled, emit, afterCommit, outcome };
