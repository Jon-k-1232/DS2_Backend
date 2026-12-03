'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../..');
const DOCS = path.join(ROOT, 'docs/platform');
const METHODS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all'];
const unique = values => [...new Set(values)];

function routerFiles(dir) {
   return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return routerFiles(file);
      return /(?:^|-)router\.js$/.test(entry.name) ? [file] : [];
   });
}

// Record the registration phase of the trusted repository source. The module
// loader supplies inert dependencies. No app configuration or services load.
function inventory() {
   const files = new Set(routerFiles(path.join(ROOT, 'src/endpoints')));
   const modules = new Map();
   const descriptions = new WeakMap();
   const routers = new Set();
   const layers = new WeakMap();

   function dependency(name, args = []) {
      const proxy = new Proxy(function () {}, {
         get: (_, key) => dependency(String(key)),
         apply: (_, receiver, params) => dependency(name, params)
      });
      descriptions.set(proxy, { name, args });
      return proxy;
   }

   function router(file) {
      const entries = [];
      const params = new Map();
      const instance = {
         set() {},
         param(key, fn) { params.set(key, fn); },
         use(...args) {
            const prefix = typeof args[0] === 'string' ? args.shift() : '/';
            entries.push({ prefix, handlers: args.flat() });
         },
         route(url) {
            const before = [];
            const chain = {};
            for (const method of METHODS) {
               chain[method] = (...handlers) => {
                  if (method === 'all') before.push(...handlers);
                  else instance[method](url, ...before, ...handlers);
                  return chain;
               };
            }
            return chain;
         }
      };
      for (const method of METHODS) {
         instance[method] = (url, ...handlers) => {
            const match = new Error().stack.split('\n').find(line => line.includes(file + ':'));
            if (!match) throw new Error('Missing registration location in ' + file);
            entries.push({ method: method.toUpperCase(), url, handlers, file, line: Number(match.match(/:(\d+):\d+\)?$/)[1]) });
            return instance;
         };
      }
      layers.set(instance, { entries, params });
      routers.add(instance);
      return instance;
   }

   function load(absolute) {
      if (modules.has(absolute)) return modules.get(absolute);
      const file = path.relative(ROOT, absolute);
      const mod = { exports: {} };
      function localRequire(id) {
         const target = path.resolve(path.dirname(absolute), id.replace(/\.js$/, '') + '.js');
         if (id.startsWith('.') && files.has(target)) return load(target);
         if (id === 'express') {
            const express = () => router(file);
            express.Router = express;
            express.json = dependency('express.json');
            express.raw = dependency('express.raw');
            return express;
         }
         if (id === '../config') return {};
         if (id.endsWith('/environmentSwitches')) return { scheduledAutomationsEnabled: () => false };
         return dependency(path.basename(id));
      }
      vm.runInNewContext(fs.readFileSync(absolute, 'utf8'), {
         require: localRequire, module: mod, exports: mod.exports, process: { env: {} }
      }, { filename: file, timeout: 2000 });
      modules.set(absolute, mod.exports);
      return mod.exports;
   }

   function describe(fn) {
      const descriptor = descriptions.get(fn);
      if (!descriptor) return { names: [fn.name], code: Function.prototype.toString.call(fn) };
      const children = descriptor.args.filter(arg => typeof arg === 'function').map(describe);
      return { names: [descriptor.name, ...children.flatMap(c => c.names)], code: children.map(c => c.code).join('\n') };
   }

   const rows = [];
   const mounted = new Set();
   function visit(instance, prefix, inherited) {
      mounted.add(instance);
      const { entries, params } = layers.get(instance);
      const active = [...inherited];
      for (const entry of entries) {
         if (!entry.method) {
            const local = [];
            for (const handler of entry.handlers) {
               if (routers.has(handler)) visit(handler, path.posix.join(prefix, entry.prefix), [...active, ...local]);
               else local.push(handler);
            }
            if (!entry.handlers.some(h => routers.has(h))) {
               if (entry.prefix !== '/') throw new Error('Unhandled path-scoped middleware at ' + entry.prefix);
               active.push(...local);
            }
            continue;
         }
         const url = path.posix.join(prefix, entry.url).replace(/\/$/, '') || '/';
         const paramGuards = [...entry.url.matchAll(/:(\w+)/g)].map(m => params.get(m[1])).filter(Boolean);
         const middleware = [...active, ...paramGuards, ...entry.handlers].map(describe);
         const names = middleware.flatMap(d => d.names);
         const handlerCode = middleware.slice(active.length + paramGuards.length).map(d => d.code).join('\n');
         const auth = unique([...names.filter(n => /^(require(Auth|Admin|SuperAdmin|Manager)|enforce(Account|Self))/.test(n)),
            ...Array.from(handlerCode.matchAll(/\b(requireManagerOrAbove|ensureAdminAccess)\s*\(/g), m => m[1])]);
         const checks = /\b((?:validate|sanitize|assert|requireValid|isValid|restoreDataTypes|positiveInt)\w*|requireObjectBody|requireAccountRow|validLedgerDate|parsePagination|getPaginationParams)\s*\(/g;
         const validation = unique([...names.filter(n => /^(validate|requireObjectBody|requireAccountRow|sanitize|assert|express\.(json|raw))/.test(n)),
            ...Array.from(handlerCode.matchAll(checks), m => m[1])]);
         if (/\b(?:status\(\s*(?:400|422)\s*\)|statusCode\s*:\s*(?:400|422))/.test(handlerCode)) validation.push('inline input checks');
         const delegates = /\b(?:[\w$]*(?:Service|service)|svc|service|s)\.\w+\s*\(|require\(['"][^'"]+['"]\)\.\w+\s*\(/.test(handlerCode);
         rows.push({ method: entry.method, path: url, file: entry.file, line: entry.line, auth, validation, delegates });
      }
   }
   visit(load(path.join(ROOT, 'src/app.js')), '/', []);
   for (const file of files) {
      if (!modules.has(file)) throw new Error('Unmounted router module: ' + path.relative(ROOT, file));
   }
   if (routers.size !== mounted.size) throw new Error('A declared router has no mount');
   return rows.sort((a, b) => a.path.localeCompare(b.path, 'en') || a.method.localeCompare(b.method, 'en'));
}

function writeInventory() {
   const rows = inventory();
   const md = [
      '# DS2 backend API inventory', '',
      `${rows.length} mounted method/path registrations. Aliases have separate rows. Source lines point to method registration.`, '',
      'Auth includes recognizable mount, router, route and parameter guards. Validation lists visible parsers and handler checks. A dash means unknown. Some handlers delegate through closures, so even an unmarked row may have additional service validation.', '',
      '## Run locally', '',
      'For a live run, start `scripts/api-matrix/local.sh`. The runner (`run.js`) cannot run on its own. It needs the signing key and identity challenge from the backend started by the launcher.', '',
      'From the backend repository root, regenerate the inventory and run the offline specs with the installed dependencies.', '',
      '```sh', 'node scripts/api-matrix/inventory.js', 'node_modules/.bin/mocha test/scripts/api-matrix-{inventory,run,s3-bucket}.spec.js', '```', '',
      'For a live matrix, use Node 24, PostgreSQL server and client binaries (including `initdb`, `pg_ctl`, `pg_dump`, `pg_restore`, `createdb`, `dropdb` and `psql`). The launcher searches `PG_BIN` first when set, for example `export PG_BIN=/Applications/Postgres.app/Contents/Versions/latest/bin`. By default it also requires MinIO and its `mc` client. Never point the matrix at a production database or supply production data.', '',
      'To use a running local S3-compatible store, export `MATRIX_S3_ENDPOINT` (for example `http://127.0.0.1:9000`), `MATRIX_S3_ACCESS_KEY_ID` and `MATRIX_S3_SECRET_ACCESS_KEY` together. Use a loopback HTTP origin with a literal IPv4 loopback address, `[::1]` or `localhost` (pinned to 127.0.0.1). This mode skips MinIO and mc. The local credentials need permission to create and remove buckets and to list, read, write, copy and delete their objects. The launcher creates `ds2-api-matrix-<runid>` and a separate bucket with a case ID suffix for each isolated probe. It empties and deletes these buckets at teardown.', '',
      'Create a plain SQL schema-only dump from a trusted, up-to-date local DS2 test database. The example assumes the local gate Postgres instance is running on port 5433 and contains `ds2_scenarios`. Use the same PostgreSQL major version for the source, dump tools and disposable cluster. Run the launcher after the dump succeeds.', '',
      '```sh', 'pg_dump --host=127.0.0.1 --port=5433 --dbname=ds2_scenarios \\',
      '  --format=plain --schema-only --no-owner --no-privileges --file=local-test-schema.sql', '```', '',
      'The launcher must bind its own API port and, in default MinIO mode, its storage port. If a dev backend already occupies port 8003, choose a free port such as 8013 in `API_BASE` below.', '',
      '```sh', 'MATRIX_ACCOUNT_ID=9001 MATRIX_FOREIGN_ACCOUNT_ID=9002 API_BASE=http://127.0.0.1:8003 \\',
      '  bash scripts/api-matrix/local.sh < local-test-schema.sql', '```', '',
      'The launcher starts an empty, private, socket-only Postgres cluster, loads the schema and dummy tenants, prepares the selected object store and starts the Express backend, then calls `node scripts/api-matrix/run.js` against that running backend. It generates the per-run signing key and session ID. The client verifies a challenge response and checks the synthetic Super Admin, User and foreign identity through the API before testing routes. Google and AI providers use local test doubles. Template ownership belongs to tenant 9001 for this run.', '',
      '`API_BASE` defaults to `http://127.0.0.1:8003` and accepts a literal IPv4 loopback HTTP origin. `MATRIX_STORAGE_PORT` defaults to 19000. Only test accounts 9001 (primary) and 9002 (foreign) are accepted. Account 1 and production mode are refused. Start in a clean shell with DS2_ENV_FILE, DATABASE_URL and libpq services unset. Supplied DB host settings must be loopback or the private matrix socket, and database names must identify the disposable matrix database or its workers. Use a separate `MATRIX_REPORT_DIR` for concurrent runs. The client uses direct HTTP without redirects. The fixture backend permits outbound connections only to its private Postgres socket, local object store and temporary loopback workers. Mutating refusal cases each get a database clone and a copy of the object bucket, so an accepted invalid request cannot spoil the next case.', '',
      'Both `api-matrix-report.md` and `api-matrix-report.json` list every case with its expected result, HTTP status and a redacted excerpt. Markdown puts failures and skipped fixtures first. Reports default to the repository root. HTTP and application status are recorded separately. The runner checks textual responses for SQL and stack traces before truncating or redacting them. Protected routes require HTTP 401 without a token. Privileged routes require HTTP 403 for the fixture User. Public, retired and tenant-restricted endpoints use their own documented status. Exit 1 means a failure, and exit 2 means incomplete coverage or setup. A missing prerequisite is listed separately from an API failure.', '',
      'The billing scenario checks seven minutes at the fixture rate of $75/hour ($15 for 0.2 hours), three issued balances ($300, $450 and $400), and a $1,000 receipt ($300, $450 and $250 applied, leaving $150). See [time pricing](../work/transactions.md) and [receipt examples](../scenarios/H2-receipts-and-aging.md).', '',
      'On exit the launcher stops the fixture services and removes the temporary cluster and run-owned buckets, including receipts, audit records and unexpected successful writes. Append-only tests run in the disposable tenant. Its receipts, audit records, locked invoices and files are removed together during teardown. Check the cleanup result in the report. An uncatchable process kill can leave the private scratch directory, services and run-owned buckets for manual removal.', '',
      '| Method | Path | Router source | Auth | Validation |',
      '| --- | --- | --- | --- | --- |',
      ...rows.map(r => `| ${r.method} | \`${r.path}\` | [${r.file}:${r.line}](../../${r.file}#L${r.line}) | ${r.auth.join(', ') || 'Public'} | ${[...r.validation, ...(r.delegates ? ['service checks unknown'] : [])].join(', ') || '—'} |`), ''
   ];
   fs.writeFileSync(path.join(DOCS, 'api-inventory.json'), JSON.stringify(rows, null, 2) + '\n');
   fs.writeFileSync(path.join(DOCS, 'api-inventory.md'), md.join('\n'));
   return rows.length;
}

module.exports = { inventory };
if (require.main === module) console.log(`Wrote ${writeInventory()} API route registrations.`);
