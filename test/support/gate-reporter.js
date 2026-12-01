'use strict';
// Mocha reporter for the release gate and CI. Prints the normal `spec` output and,
// when GATE_RESULT_FILE is set, writes { passing, failing, pending } there on 'end'.
// Counts come straight from runner events so they do not depend on mocha internals.
const fs = require('fs');
const { Spec } = require('mocha').reporters;

class GateReporter extends Spec {
   constructor(runner, options) {
      super(runner, options);
      const counts = { passing: 0, failing: 0, pending: 0 };
      runner.on('pass', () => { counts.passing += 1; });
      runner.on('fail', () => { counts.failing += 1; });
      runner.on('pending', () => { counts.pending += 1; });
      runner.once('end', () => {
         if (process.env.GATE_RESULT_FILE) fs.writeFileSync(process.env.GATE_RESULT_FILE, `${JSON.stringify(counts)}\n`);
      });
   }
}

module.exports = GateReporter;
