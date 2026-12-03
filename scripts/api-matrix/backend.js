'use strict';

// Local fixture entry point. Use the application's real middleware, knex pool,
// HTTP handlers and storage implementation on the isolated resources in local.sh.
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { endpoint, bucketName } = require('./s3-bucket');
const { target, runId } = require('./run');

async function serve() {
   const base = target(process.env);
   const external = process.env.MATRIX_EXTERNAL_STORE === '1';
   const sessionId = runId(process.env);
   const probe = typeof process.send === 'function' && /^ds2_probe_[a-f0-9]{16}$/.test(process.env.DATABASE_NAME) &&
      process.env.S3_BUCKET_NAME === (external ? bucketName(sessionId, process.env.DATABASE_NAME.slice(-16)) : process.env.DATABASE_NAME.replace(/_/g, '-'));
   if (probe) process.on('disconnect', () => process.exit(0));
   const workerPorts = new Set();
   const socket = process.env.DB_DEV_HOST;
   const storage = new URL(endpoint(process.env.S3_ENDPOINT));
   if (process.env.NODE_ENV !== 'test' || (!probe && process.env.DATABASE_NAME !== 'ds2_matrix') ||
       !/^\/tmp\/ds2-api-matrix\.[a-zA-Z0-9]+$/.test(socket) || fs.realpathSync(socket) !== process.cwd() ||
       (external && !probe && process.env.S3_BUCKET_NAME !== bucketName(sessionId)) ||
       !process.env.MATRIX_SESSION || !process.env.JWT_SECRET) throw Error('Invalid disposable backend configuration');
   const connect = net.Socket.prototype.connect;
   net.Socket.prototype.connect = function (...args) {
      const options = Array.isArray(args[0]) ? args[0][0] : net._normalizeArgs(args)[0];
      if (options.path !== socket + '/.s.PGSQL.5432' &&
          !(options.host === storage.hostname.replace(/^\[|\]$/g, '') && Number(options.port) === Number(storage.port || 80)) &&
          !(options.host === '127.0.0.1' && workerPorts.has(Number(options.port)))) {
         throw Error('External services are disabled in the API matrix');
      }
      return connect.apply(this, args);
   };
   // Same provider doubles as integration CI. Replace only the external Google
   // verification call, so the app still verifies domain and looks up the user.
   const helpers = require('../../test/fixtures/integrationHelpers');
   helpers.installStubbedAws();
   helpers.installStubbedLocalLlm();
   require('google-auth-library').OAuth2Client.prototype.verifyIdToken = async ({ idToken }) => {
      if (idToken !== 'matrix-google-fixture') throw Error('Invalid fixture credential');
      return { getPayload: () => ({ email: 'eliza+test@example.com', hd: 'matrix.test', email_verified: true }) };
   };
   const app = require('../../src/app');
   require('../../src/endpoints/accountAudit/account-audit-narrative').generateAuditNarrative = async () => null;
   const db = require('../../src/utils/db');
   const accounts = await db('accounts').orderBy('account_id').pluck('account_id');
   if (probe ? accounts.includes(1) || !accounts.includes(9001) || !accounts.includes(9002) : String(accounts) !== '9001,9002') throw Error('Unexpected fixture tenants');
   app.set('db', db);
   require('../../src/endpoints/accountAudit/integrity/integrity-checks').useDb(db);
   let version = 0;
   const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/__matrix__/identity') {
         const nonce = req.headers['x-matrix-challenge'];
         if (typeof nonce !== 'string' || !/^[a-f0-9]{48}$/.test(nonce)) return res.writeHead(400).end();
         return res.end(crypto.createHmac('sha256', process.env.JWT_SECRET).update(process.env.MATRIX_SESSION + nonce).digest('hex'));
      }
      if (req.headers['x-matrix-session'] !== process.env.MATRIX_SESSION) return res.writeHead(403).end();
      if (!probe && req.headers['x-matrix-isolate'] === '1') {
         require('./isolate').isolated(req, res, version, workerPorts).catch(() => {
            res.writeHead(503, { 'Content-Type': 'application/json', 'X-Matrix-Fixture-Error': '1' })
               .end(JSON.stringify({ message: 'Could not prepare or remove the isolated fixture.' }));
         });
         return;
      }
      version++;
      app(req, res);
   });
   server.listen(probe ? 0 : Number(base.port || 80), '127.0.0.1', () => {
      if (probe) process.send(server.address().port);
      else fs.writeFileSync('ready', 'ready\n');
   });
}

if (require.main === module) serve().catch(() => { console.error('Matrix backend setup failed'); process.exit(2); });
