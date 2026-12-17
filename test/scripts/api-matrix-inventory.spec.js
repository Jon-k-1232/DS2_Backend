'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inventory } = require('../../scripts/api-matrix/inventory');

describe('API matrix route inventory', function () {
   const root = path.resolve(__dirname, '../..');
   let rows, byKey;
   before(function () {
      rows = inventory();
      byKey = new Map(rows.map(r => [r.method + ' ' + r.path, r]));
   });

   it('indexes over 100 distinct mounted registrations with method, path and source line', function () {
      assert.ok(rows.length > 100);
      assert.equal(rows.length, byKey.size);
      const sources = new Map();
      for (const row of rows) {
         assert.match(row.path, /^\//);
         assert.match(row.method, /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|ALL)$/);
         assert.match(row.file, /^src\/endpoints\//);
         if (!sources.has(row.file)) sources.set(row.file, fs.readFileSync(path.join(root, row.file), 'utf8').split('\n'));
         const sourceLine = sources.get(row.file)[row.line - 1];
         assert.ok(sourceLine && sourceLine.includes('.' + row.method.toLowerCase() + '('), row.file + ':' + row.line);
      }
   });

   it('retains aliases, nested mounts, exports in loops and the wildcard', function () {
      for (const prefix of ['/accountAudit', '/account-audit']) {
         const r = byKey.get('GET ' + prefix + '/explain/:customerID/:accountID/:userID');
         assert.ok(r.auth.includes('requireManagerOrAdmin'));
         assert.ok(!r.auth.includes('requireSuperAdmin'));
      }
      assert.ok(byKey.has('POST /invoices/drafts/:draftId/approve/:accountID/:userID'));
      assert.ok(byKey.has('POST /credits/:creditID/refunds'));
      assert.ok(byKey.has('GET /analytics/billingPerformance/:accountID/:userID/export'));
      for (const suffix of ['', '/export']) {
         const route = byKey.get('GET /analytics/clientWork/:accountID/:userID' + suffix);
         for (const guard of ['requireAuth', 'requireSuperAdmin', 'enforceAccountId']) assert.ok(route.auth.includes(guard));
      }
      assert.ok(byKey.has('ALL /ai-integration/*'));
   });

   it('distinguishes public, chained role guards, parameter checks and validation', function () {
      assert.deepEqual(byKey.get('GET /healthz').auth, []);
      const user = byKey.get('POST /user/createUser/:accountID/:userID');
      for (const name of ['requireAuth', 'requireSuperAdmin', 'enforceAccountId', 'enforceSelfOrPrivileged']) {
         assert.ok(user.auth.includes(name), name);
      }
      assert.ok(user.validation.includes('sanitizeFields'));
      assert.ok(byKey.get('POST /customer/createCustomer/:accountID/:userID').validation.includes('requireObjectBody'));
   });
});
