'use strict';
// scripts/dev/test-target.js (gate / shared test targets) and the refusal paths of scripts/dev/start-test-backend.sh.
// Every case writes throwaway env files in os.tmpdir(); the real .env files are never read. Host names below use
// the reserved .invalid TLD. No network, no database.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');
const net = require('net');
const { resolveTarget, banner, TargetError, portListening, portPublishedByTunnel, checkPort } = require('../../scripts/dev/test-target');

const REPO_ROOT = path.resolve(__dirname, '../..');
const DB_PASSWORD = 'pw-Zq81-never-print';
const S3_SECRET = 's3-secret-Kx27-never-print';

const GATE = {
   NODE_ENV: 'development',
   DB_DEV_HOST: '127.0.0.1',
   DB_DEV_PORT: '5433',
   DATABASE_NAME: 'ds2_local',
   DATABASE_USER: 'ds2',
   DATABASE_PASSWORD: DB_PASSWORD,
   S3_ENDPOINT: 'http://127.0.0.1:9000',
   S3_BUCKET_NAME: 'ds2-local',
   S3_ACCESS_KEY_ID: 'minio',
   S3_SECRET_ACCESS_KEY: S3_SECRET
};
const SHARED = {
   NODE_ENV: 'development',
   DB_DEV_HOST: 'shared-test.invalid',
   DB_DEV_PORT: '5432',
   DATABASE_NAME: 'ds2_shared',
   DATABASE_USER: 'ds2',
   DATABASE_PASSWORD: DB_PASSWORD,
   S3_ENDPOINT: 'http://shared-test.invalid:9000',
   S3_BUCKET_NAME: 'ds2-shared-local',
   S3_ACCESS_KEY_ID: 'minio',
   S3_SECRET_ACCESS_KEY: S3_SECRET
};

describe('scripts/dev/test-target.js', () => {
   const roots = [];
   after(() => roots.forEach(r => fs.rmSync(r, { recursive: true, force: true })));

   // A temp repo root holding only the given env files: { '.env.local': {KEY: value} }.
   function makeRoot(files) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds2-test-target-'));
      roots.push(root);
      for (const [name, values] of Object.entries(files)) {
         fs.writeFileSync(path.join(root, name), Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
      }
      return root;
   }
   const gate = (overrides = {}, env = {}) => resolveTarget('gate', { root: makeRoot({ '.env.local': { ...GATE, ...overrides } }), env });
   const shared = (overrides = {}, env = {}) => resolveTarget('shared', { root: makeRoot({ '.env.shared': { ...SHARED, ...overrides } }), env });

   describe('gate', () => {
      it('accepts loopback Postgres and loopback MinIO from .env.local', () => {
         const r = gate();
         expect(r.target).to.equal('gate');
         expect(path.basename(r.envFile)).to.equal('.env.local');
         expect(r.db).to.deep.equal({ host: '127.0.0.1', port: '5433', name: 'ds2_local' });
         expect(r.s3.endpoint).to.equal('http://127.0.0.1:9000');
         for (const host of ['localhost', '::1']) expect(gate({ DB_DEV_HOST: host }).db.host).to.equal(host);
         expect(gate({ S3_ENDPOINT: 'http://localhost:9000' }).s3.endpoint).to.equal('http://localhost:9000');
      });

      it('rejects a non-loopback database host (file or environment)', () => {
         expect(() => gate({ DB_DEV_HOST: 'shared-test.invalid' })).to.throw(TargetError, /DB_DEV_HOST is not a loopback host/);
         expect(() => gate({ DB_DEV_HOST: '127.0.0.1.shared-test.invalid' })).to.throw(TargetError, /DB_DEV_HOST/);
         expect(() => gate({ DB_PROD_HOST: 'db.shared-test.invalid' })).to.throw(TargetError, /DB_PROD_HOST/);
         expect(() => gate({}, { DB_DEV_HOST: 'shared-test.invalid' })).to.throw(TargetError, /environment variable DB_DEV_HOST/);
         expect(() => gate({ DB_DEV_HOST: '' })).to.throw(TargetError, /DB_DEV_HOST is not set/);
      });

      it('rejects tricky and non-loopback S3 URLs', () => {
         for (const url of [
            'http://127.0.0.1:9000@evil',
            'http://127.0.0.1:9000@evil.invalid/',
            'http://127.0.0.1.evil.invalid:9000',
            'ftp://127.0.0.1:9000',
            '127.0.0.1:9000',
            'http://shared-test.invalid:9000'
         ]) {
            expect(() => gate({ S3_ENDPOINT: url }), url).to.throw(TargetError, /S3_ENDPOINT is not a loopback/);
         }
         expect(() => gate({}, { S3_ENDPOINT: 'http://127.0.0.1:9000@evil' })).to.throw(TargetError, /environment variable S3_ENDPOINT/);
      });

      it('rejects a missing .env.local and NODE_ENV=production', () => {
         expect(() => resolveTarget('gate', { root: makeRoot({}), env: {} })).to.throw(TargetError, /missing \.env\.local/);
         expect(() => gate({ NODE_ENV: 'production' })).to.throw(TargetError, /NODE_ENV is production/);
      });

      it('never reads .env.shared', () => {
         const root = makeRoot({ '.env.shared': SHARED });
         expect(() => resolveTarget('gate', { root, env: {} })).to.throw(TargetError, /missing \.env\.local/);
      });
   });

   describe('shared', () => {
      it('accepts a LAN test host from .env.shared', () => {
         const r = shared();
         expect(r.target).to.equal('shared');
         expect(path.basename(r.envFile)).to.equal('.env.shared');
         expect(r.db).to.deep.equal({ host: 'shared-test.invalid', port: '5432', name: 'ds2_shared' });
         expect(r.s3.bucket).to.equal('ds2-shared-local');
      });

      it('requires .env.shared to exist', () => {
         const root = makeRoot({ '.env.local': GATE });
         expect(() => resolveTarget('shared', { root, env: {} })).to.throw(TargetError, /missing \.env\.shared/);
      });

      it('rejects a loopback database host (it would be the gate database)', () => {
         for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]', '127.0.1.1', '0.0.0.0', '::ffff:127.0.0.1']) {
            expect(() => shared({ DB_DEV_HOST: host }), host).to.throw(TargetError, /DB_DEV_HOST is a loopback host/);
         }
         expect(() => shared({}, { DB_DEV_HOST: 'localhost' })).to.throw(TargetError, /environment variable DB_DEV_HOST/);
         expect(() => shared({ DB_DEV_HOST: '' })).to.throw(TargetError, /DB_DEV_HOST is not set/);
      });

      it('rejects an RDS host in any database host key', () => {
         expect(() => shared({ DB_DEV_HOST: 'ds2.example123.us-west-2.rds.amazonaws.com' })).to.throw(TargetError, /DB_DEV_HOST is an RDS host/);
         expect(() => shared({ DB_DEV_HOST: 'DS2.EXAMPLE123.US-WEST-2.RDS.AMAZONAWS.COM' })).to.throw(TargetError, /RDS host/);
         expect(() => shared({ DB_PROD_HOST: 'ds2.example123.us-west-2.rds.amazonaws.com' })).to.throw(TargetError, /DB_PROD_HOST is an RDS host/);
         expect(() => shared({}, { DB_HOST: 'x.rds.amazonaws.com' })).to.throw(TargetError, /environment variable DB_HOST/);
      });

      it('rejects ds2_prod names unless the file allows the copy name', () => {
         expect(() => shared({ DATABASE_NAME: 'ds2_prod' })).to.throw(TargetError, /production database name/);
         expect(() => shared({ DATABASE_NAME: 'DS2_PROD' })).to.throw(TargetError, /production database name/);
         expect(() => shared({ DATABASE_NAME: 'ds2_prod', SHARED_ALLOW_DB_NAMES: 'ds2_prod' })).to.throw(TargetError, /production database name/);
         expect(() => shared({ DATABASE_NAME: 'ds2_prod_copy' })).to.throw(TargetError, /SHARED_ALLOW_DB_NAMES/);
         expect(() => shared({ DATABASE_NAME: 'ds2_prod_copy', SHARED_ALLOW_DB_NAMES: 'ds2_prod_other' })).to.throw(TargetError, /SHARED_ALLOW_DB_NAMES/);
         // The caller's shell cannot allow a name; only the file can.
         expect(() => shared({ DATABASE_NAME: 'ds2_prod_copy' }, { SHARED_ALLOW_DB_NAMES: 'ds2_prod_copy' })).to.throw(TargetError, /SHARED_ALLOW_DB_NAMES/);
         expect(() => shared({}, { DATABASE_NAME: 'ds2_prod' })).to.throw(TargetError, /environment variable DATABASE_NAME/);
         expect(shared({ DATABASE_NAME: 'ds2_prod_copy', SHARED_ALLOW_DB_NAMES: 'ds2_prod_other, ds2_prod_copy' }).db.name).to.equal('ds2_prod_copy');
         expect(() => shared({ DATABASE_NAME: '' })).to.throw(TargetError, /DATABASE_NAME is not set/);
      });

      it('rejects NODE_ENV=production (file or environment)', () => {
         expect(() => shared({ NODE_ENV: 'production' })).to.throw(TargetError, /NODE_ENV is production/);
         expect(() => shared({}, { NODE_ENV: 'production' })).to.throw(TargetError, /environment variable NODE_ENV is production/);
      });

      it("rejects buckets not ending in '-local' and AWS S3 endpoints", () => {
         for (const bucket of ['ds2-prod', 'ds2-local-backup', 'ds2-shared-LOCAL', 'ds2local']) {
            expect(() => shared({ S3_BUCKET_NAME: bucket }), bucket).to.throw(TargetError, /S3_BUCKET_NAME does not end in '-local'/);
         }
         expect(() => shared({ S3_BUCKET_NAME: '' })).to.throw(TargetError, /S3_BUCKET_NAME is not set/);
         expect(() => shared({}, { S3_BUCKET_NAME: 'ds2-prod' })).to.throw(TargetError, /environment variable S3_BUCKET_NAME/);
         expect(() => shared({ S3_ENDPOINT: 'https://s3.us-west-2.amazonaws.com' })).to.throw(TargetError, /AWS endpoint/);
         expect(() => shared({ S3_ENDPOINT: 'not a url' })).to.throw(TargetError, /S3_ENDPOINT is not a URL/);
      });
   });

   describe('target names', () => {
      it('fails for unknown target names', () => {
         const root = makeRoot({ '.env.local': GATE, '.env.shared': SHARED, '.env.prod': SHARED });
         for (const name of ['prod', 'production', 'local', 'GATE', '', undefined, 'constructor', '__proto__', 'toString']) {
            expect(() => resolveTarget(name, { root, env: {} }), String(name)).to.throw(TargetError, /unknown target/);
         }
      });

      it('refuses when DS2_ENV_FILE or the target file points at a production env file', () => {
         expect(() => gate({}, { DS2_ENV_FILE: '.env.prod' })).to.throw(TargetError, /DS2_ENV_FILE/);
         expect(() => shared({}, { DS2_ENV_FILE: '/somewhere/.env.prod' })).to.throw(TargetError, /DS2_ENV_FILE/);
         const root = makeRoot({ '.env.prod': SHARED });
         fs.symlinkSync(path.join(root, '.env.prod'), path.join(root, '.env.shared'));
         expect(() => resolveTarget('shared', { root, env: {} })).to.throw(TargetError, /resolves to a production env file/);
      });

      it('the CLI exits 2 for an unknown target', () => {
         const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/dev/test-target.js'), 'prod'], { encoding: 'utf8' });
         expect(res.status).to.equal(2);
         expect(res.stderr).to.match(/unknown target 'prod'/);
         expect(res.stdout).to.equal('');
      });
   });

   describe('banner', () => {
      it('shows target, DB host:port/name and S3 endpoint, never the passwords', () => {
         const g = banner(gate());
         expect(g).to.equal('target: gate (loopback) | db 127.0.0.1:5433/ds2_local | s3 http://127.0.0.1:9000 bucket ds2-local');
         const s = banner(shared({ S3_ENDPOINT: `http://minio:${S3_SECRET}@shared-test.invalid:9000/path?x=${DB_PASSWORD}` }));
         expect(s).to.equal('target: shared (LAN test host) | db shared-test.invalid:5432/ds2_shared | s3 http://shared-test.invalid:9000 bucket ds2-shared-local');
         for (const line of [g, s]) {
            expect(line).to.not.include(DB_PASSWORD);
            expect(line).to.not.include(S3_SECRET);
            expect(line.split('\n')).to.have.length(1);
         }
      });

      it('refusal messages never contain the password', () => {
         try {
            shared({ DB_DEV_HOST: 'localhost', DATABASE_PASSWORD: DB_PASSWORD });
            expect.fail('should refuse');
         } catch (e) {
            expect(e).to.be.instanceOf(TargetError);
            expect(e.message).to.not.include(DB_PASSWORD);
         }
      });
   });
});

describe('scripts/dev/test-target.js port checks', () => {
   const homes = [];
   let server;
   after(() => homes.forEach(h => fs.rmSync(h, { recursive: true, force: true })));
   afterEach(done => (server ? server.close(() => { server = null; done(); }) : done()));

   // A temp HOME with .cloudflared/<name> files: { 'config.yml': 'text' }.
   function makeHome(files = {}) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds2-test-home-'));
      homes.push(home);
      if (Object.keys(files).length) fs.mkdirSync(path.join(home, '.cloudflared'));
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, '.cloudflared', name), text);
      return home;
   }
   const tunnelConfig = service => `tunnel: example\ningress:\n  - hostname: app.example.invalid\n    service: ${service}\n  - service: http_status:404\n`;
   const listen = () => new Promise((resolve, reject) => {
      server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
   });

   it('portListening sees a listening socket', async function () {
      if (spawnSync('lsof', ['-v']).error) this.skip();
      const port = await listen();
      expect(portListening(port)).to.equal(true);
      expect(() => checkPort(port, { homeDir: makeHome(), env: {} })).to.throw(TargetError, new RegExp(`port ${port} is already listening`));
      await new Promise(resolve => server.close(resolve));
      server = null;
      expect(portListening(port)).to.equal(false);
   });

   it('portPublishedByTunnel finds localhost:<port> and 127.0.0.1:<port> in ~/.cloudflared/*.yml', () => {
      const home = makeHome({ 'config.yml': tunnelConfig('http://localhost:8003'), 'other.yml': tunnelConfig('http://127.0.0.1:9100') });
      expect(portPublishedByTunnel(home, 8003)).to.deep.equal([path.join(home, '.cloudflared', 'config.yml')]);
      expect(portPublishedByTunnel(home, 9100)).to.deep.equal([path.join(home, '.cloudflared', 'other.yml')]);
      // Not a prefix match, not another host, not a non-yml file.
      for (const port of [800, 80030, 8004]) expect(portPublishedByTunnel(home, port), String(port)).to.deep.equal([]);
      const other = makeHome({ 'config.yml': tunnelConfig('http://mylocalhost:8003'), 'notes.txt': 'localhost:8003' });
      expect(portPublishedByTunnel(other, 8003)).to.deep.equal([]);
      expect(portPublishedByTunnel(makeHome(), 8003)).to.deep.equal([]);
   });

   it('checkPort refuses a tunnel-published port unless ALLOW_PUBLISHED_PORT=1', () => {
      const home = makeHome({ 'config.yml': tunnelConfig('http://localhost:8003') });
      const notListening = () => false;
      expect(() => checkPort(8003, { homeDir: home, env: {}, portListening: notListening }))
         .to.throw(TargetError, /port 8003 is published by a local tunnel .*Pick another port/);
      expect(() => checkPort(8003, { homeDir: home, env: { ALLOW_PUBLISHED_PORT: 'true' }, portListening: notListening })).to.throw(TargetError);
      expect(checkPort(8003, { homeDir: home, env: { ALLOW_PUBLISHED_PORT: '1' }, portListening: notListening })).to.have.length(1);
      expect(checkPort(8004, { homeDir: home, env: {}, portListening: notListening })).to.deep.equal([]);
      // The override never covers a listening port.
      expect(() => checkPort(8004, { homeDir: home, env: { ALLOW_PUBLISHED_PORT: '1' }, portListening: () => true }))
         .to.throw(TargetError, /port 8004 is already listening/);
   });

   it('the CLI --check-port exits 2 for a published port, using HOME', () => {
      const home = makeHome({ 'config.yml': tunnelConfig('http://127.0.0.1:8003') });
      // A port nothing listens on is not guaranteed; 8003 may be in use on a dev machine, so accept either refusal.
      const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/dev/test-target.js'), '--check-port', '8003'], {
         encoding: 'utf8',
         env: { ...process.env, HOME: home, ALLOW_PUBLISHED_PORT: '' }
      });
      expect(res.status).to.equal(2);
      expect(res.stderr).to.match(/port 8003 is (published by a local tunnel|already listening)/);
   });
});

describe('scripts/dev/start-test-backend.sh refusals', () => {
   const run = (args, extraEnv) => spawnSync('bash', [path.join(REPO_ROOT, 'scripts/dev/start-test-backend.sh'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
      timeout: 30000
   });

   it('refuses when DS2_ENV_FILE points at .env.prod', () => {
      for (const file of ['.env.prod', './.env.prod', '/tmp/x/.env.prod']) {
         const res = run(['gate'], { DS2_ENV_FILE: file });
         expect(res.status, file).to.equal(2);
         expect(res.stderr).to.match(/DS2_ENV_FILE points at a production env file/);
      }
   });

   it('refuses an unknown target and a bad port before starting anything', () => {
      const bad = run(['prod'], { DS2_ENV_FILE: '' });
      expect(bad.status).to.equal(2);
      expect(bad.stderr).to.match(/unknown target 'prod'/);
      const port = run(['gate', '80x'], { DS2_ENV_FILE: '' });
      expect(port.status).to.equal(2);
      expect(port.stderr).to.match(/port must be a number/);
   });
});
