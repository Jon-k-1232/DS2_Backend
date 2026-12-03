'use strict';

// A failed validation may actually commit. Give each mutating refusal its
// own database and object bucket while preserving the real commit semantics
// of the HTTP handler. Only the disposable backend imports this module.
const { fork, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const exec = promisify(execFile);
const { bucketName, operate } = require('./s3-bucket');
const { runId } = require('./run');
const scratch = process.env.DB_DEV_HOST;
const pgEnv = { PATH: process.env.PATH, HOME: process.env.HOME, PGHOST: scratch,
   PGPORT: '5432', PGUSER: 'ds2', PGDATABASE: 'postgres' };
const command = (name, args) => exec(name, args, { env: pgEnv, timeout: 120000 });
const mc = (...args) => command('mc', ['--config-dir', path.join(scratch, 'mc'), ...args]);
let checkpoint;
let revision = -1;

async function snapshot(version) {
   if (checkpoint && revision === version) return checkpoint;
   const template = 'ds2_snapshot_' + randomBytes(8).toString('hex');
   const dump = path.join(scratch, 'matrix.dump');
   // The source remains open to the ordinary backend. pg_dump takes a
   // consistent snapshot without interrupting its connections or background work.
   await command('pg_dump', ['-Fc', '--no-owner', '--no-acl', '-f', dump, 'ds2_matrix']);
   await command('createdb', ['-T', 'template0', template]);
   await command('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '-d', template, dump]);
   if (checkpoint) await command('dropdb', [checkpoint]);
   checkpoint = template;
   revision = version;
   return template;
}

async function isolated(req, res, version, workerPorts) {
   const caseId = randomBytes(8).toString('hex');
   const name = 'ds2_probe_' + caseId;
   const external = process.env.MATRIX_EXTERNAL_STORE === '1';
   const sessionId = runId(process.env);
   const bucket = external ? bucketName(sessionId, caseId) : name.replace(/_/g, '-');
   let dbCreated = false, bucketCreated = false, child, port, closed, result;
   try {
      const template = await snapshot(version);
      await command('createdb', ['-T', template, name]);
      dbCreated = true;
      if (external) {
         await operate('copy-for-case', sessionId, caseId);
         bucketCreated = true;
      } else {
         await mc('mb', 'scratch/' + bucket);
         bucketCreated = true;
         await mc('mirror', 'scratch/ds2-matrix', 'scratch/' + bucket);
      }
      child = fork(path.join(__dirname, 'backend.js'), [], { env: { ...process.env, DATABASE_NAME: name, S3_BUCKET_NAME: bucket },
         stdio: ['ignore','ignore','ignore','ipc'] });
      closed = once(child, 'exit');
      const timeout = AbortSignal.timeout(30000);
      [port] = await Promise.race([once(child, 'message', { signal: timeout }), closed.then(() => { throw Error('Worker exited'); })]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Unexpected worker address');
      workerPorts.add(port);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = { ...req.headers, connection: 'close' };
      delete headers['x-matrix-isolate'];
      const probe = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers,
         agent: false, signal: AbortSignal.timeout(60000) });
      const reply = once(probe, 'response');
      probe.end(Buffer.concat(chunks));
      const [response] = await reply;
      const data = [];
      for await (const chunk of response) data.push(chunk);
      result = { status: response.statusCode, headers: response.headers, body: Buffer.concat(data) };
   } finally {
      if (port) workerPorts.delete(port);
      if (child && child.exitCode == null && !child.signalCode) child.kill('SIGKILL');
      if (closed) await closed;
      if (dbCreated) await command('dropdb', ['--force', name]);
      if (bucketCreated) {
         if (external) await operate('empty-and-delete', sessionId, caseId);
         else await mc('rb', '--force', 'scratch/' + bucket);
      }
   }
   res.writeHead(result.status, result.headers).end(result.body);
}
module.exports = { isolated };
