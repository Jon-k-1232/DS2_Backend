#!/usr/bin/env node
'use strict';
// In-memory timing of Explain, the Account audit and the legacy AR derive on the synthetic 20,000-transaction client
// (test/endpoints/accountAudit/_syntheticCustomer.js). No database, no network.
//
//   node scripts/bench-explain-scale.js                 # this checkout's src/
//   node scripts/bench-explain-scale.js --src <dir>     # another checkout's src/ (for a before/after comparison),
//                                                       # e.g. a worktree of the previous commit: git worktree add /tmp/before <sha>
//                                                       # then ln -s "$PWD/node_modules" /tmp/before/node_modules
//   node scripts/bench-explain-scale.js --runs 7
const path = require('path');
const { performance } = require('node:perf_hooks');

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const src = path.resolve(arg('--src') || path.join(__dirname, '..', 'src'));
const runs = Math.max(1, Number(arg('--runs')) || 5);
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { build, legacyLedger } = require('../test/endpoints/accountAudit/_syntheticCustomer');
const explainService = require(path.join(src, 'endpoints/accountAudit/explain/explain-service'));
const { auditCustomerLedger } = require(path.join(src, 'endpoints/accountAudit/account-audit-logic'));
const legacy = require(path.join(src, 'endpoints/payments/legacy-obligations'));

function median(fn) {
   const times = [];
   for (let i = 0; i < runs; i++) {
      const started = performance.now();
      fn();
      times.push(performance.now() - started);
   }
   times.sort((a, b) => a - b);
   return Math.round(times[Math.floor(times.length / 2)]);
}

const data = build();
const ledger = legacyLedger();
const results = {
   'explainScope (20k transactions)': median(() => explainService.explainScope(data.explainInput())),
   'auditCustomerLedger with ledger (20k)': median(() => auditCustomerLedger({ customer: data.customer, ...data.rows, ...data.period })),
   'legacy derive (2k statements, 8k payments)': median(() => legacy.derive(ledger.invoices, ledger.billedCents, { asOf: ledger.asOf, payments: ledger.payments }))
};
console.log(`src: ${src}  (median of ${runs} runs, ms)`);
for (const [name, ms] of Object.entries(results)) console.log(`${String(ms).padStart(7)}  ${name}`);
