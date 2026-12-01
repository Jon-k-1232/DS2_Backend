/* eslint-disable no-console */
// Builds the local release-gate record. Called by run-local-gate.sh.
//   node scripts/release/build-gate-record.js <out.json> <sha> <branch> <unit-result.json> <unit-exit> <integration-results.tsv>
// A suite passes only when mocha exited 0, reported no failing test and at least one passing
// test (a suite that skipped everything must not count as green).
const fs = require('fs');
const os = require('os');
const path = require('path');

const [out, sha, branch, unitFile, unitExit, tsvFile] = process.argv.slice(2);
if (!out || !sha || !tsvFile) {
   console.error('usage: build-gate-record.js <out.json> <sha> <branch> <unit-result.json> <unit-exit> <integration-results.tsv>');
   process.exit(2);
}

const readJson = file => {
   try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { return null; }
};

const unitCounts = readJson(unitFile);
const unit = {
   passing: unitCounts ? unitCounts.passing : 0,
   failing: unitCounts ? unitCounts.failing : 1,
   pending: unitCounts ? unitCounts.pending : 0,
   exit_code: Number(unitExit)
};
// The local gate has the sibling repos and databases, so a pending (skipped) unit test means something is missing.
unit.pass = unit.exit_code === 0 && unit.failing === 0 && unit.pending === 0 && unit.passing > 0;

let tsv = '';
try { tsv = fs.readFileSync(tsvFile, 'utf8'); } catch (err) { /* no integration results at all */ }
const specs = tsv.split('\n').filter(Boolean).map(line => {
   const [spec, env, passing, failing, pending, exitCode, pass] = line.split('\t');
   return { spec, env, passing: Number(passing), failing: Number(failing), pending: Number(pending), exit_code: Number(exitCode), pass: pass === '1' };
});

const sum = key => specs.reduce((n, s) => n + s[key], 0);
const integration = {
   specs,
   totals: { specs: specs.length, specs_passed: specs.filter(s => s.pass).length, specs_failed: specs.filter(s => !s.pass).length, passing: sum('passing'), failing: sum('failing'), pending: sum('pending') }
};

const record = {
   gate_version: 1,
   sha,
   branch,
   created_at: new Date().toISOString(),
   node: process.version,
   host: os.hostname(),
   overall_pass: unit.pass && specs.length > 0 && specs.every(s => s.pass),
   unit,
   integration
};

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(`release gate record: ${out}`);
console.log(`unit: ${unit.pass ? 'PASS' : 'FAIL'} (${unit.passing} passing, ${unit.failing} failing, ${unit.pending} pending)`);
console.log(`integration: ${integration.totals.specs_passed}/${integration.totals.specs} specs passed`);
console.log(`overall_pass: ${record.overall_pass}`);
process.exit(record.overall_pass ? 0 : 1);
