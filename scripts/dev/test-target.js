'use strict';
// Resolves a local test target to its env file and validated settings. See docs/platform/test-targets.md.
//
//   node scripts/dev/test-target.js gate|shared              # prints the one-line banner
//   node scripts/dev/test-target.js gate|shared --env-file   # prints the absolute env file path
//   node scripts/dev/test-target.js --check-port <port>      # refuses a listening or tunnel-published port
//
// Exit code 2 (message on stderr, naming keys but never values) when the target is unknown or its settings are
// refused. Targets:
//   gate    .env.local   loopback Postgres and loopback MinIO only (the release-gate machine setup).
//   shared  .env.shared  the shared LAN test host; refuses loopback DB hosts and anything production-looking.
// The release gate (scripts/release/*.sh) never uses this module and never reads .env.shared.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '../..');
const TARGETS = Object.freeze({ gate: '.env.local', shared: '.env.shared' });
const HOST_KEYS = ['DB_HOST', 'DB_DEV_HOST', 'DB_PROD_HOST'];
// Keys whose effective value is checked. dotenv never overwrites a variable that is already in the
// environment (even an empty one), so for these the environment beats the env file.
const CHECKED_KEYS = [...HOST_KEYS, 'DB_DEV_PORT', 'DATABASE_NAME', 'NODE_ENV', 'S3_ENDPOINT', 'S3_BUCKET_NAME'];
// Same lists as is_loopback / is_loopback_url in scripts/release/run-local-gate.sh.
const GATE_LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];
const GATE_LOOPBACK_URL_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'];

class TargetError extends Error {
   constructor(message) {
      super(message);
      this.name = 'TargetError';
   }
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isGateLoopbackHost(host) {
   return GATE_LOOPBACK_HOSTS.includes(host);
}

// True only for an http(s) URL whose host is exactly loopback. Node's URL parser, as in run-local-gate.sh, so
// userinfo like http://127.0.0.1:9000@elsewhere resolves to the real host.
function isLoopbackUrl(value) {
   try {
      const u = new URL(value);
      return ['http:', 'https:'].includes(u.protocol) && GATE_LOOPBACK_URL_HOSTNAMES.includes(u.hostname);
   } catch (e) {
      return false;
   }
}

// Broad loopback / this-machine test for the shared target, which must never land on the gate database.
function looksLocalHost(host) {
   const v = String(host).trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
   return v === 'localhost' || v.endsWith('.localhost') || v === '::1' || v === '0:0:0:0:0:0:0:1'
      || v === '::' || v === '0.0.0.0' || /^127\.\d+\.\d+\.\d+$/.test(v) || /^::ffff:127\./.test(v);
}

function isProdEnvFileName(p) {
   return path.basename(String(p)).startsWith('.env.prod');
}

function realpathOrSelf(p) {
   try {
      return fs.realpathSync(p);
   } catch (e) {
      return p;
   }
}

// http(s)://host[:port] only: never userinfo, path or query.
function safeOrigin(value) {
   try {
      const u = new URL(value);
      return `${u.protocol}//${u.host}`;
   } catch (e) {
      return '(unparsable)';
   }
}

function resolveTarget(name, options = {}) {
   const root = options.root || ROOT;
   const env = options.env || process.env;
   if (typeof name !== 'string' || !hasOwn(TARGETS, name)) {
      throw new TargetError(`unknown target '${name === undefined ? '' : name}' (expected gate or shared)`);
   }
   if (env.DS2_ENV_FILE && (isProdEnvFileName(env.DS2_ENV_FILE) || isProdEnvFileName(realpathOrSelf(path.resolve(root, env.DS2_ENV_FILE))))) {
      throw new TargetError('DS2_ENV_FILE points at a production env file. Refusing.');
   }
   const fileName = TARGETS[name];
   const envFile = path.join(root, fileName);
   if (!fs.existsSync(envFile)) throw new TargetError(`missing ${fileName} (the env file for target ${name}).`);
   if (isProdEnvFileName(realpathOrSelf(envFile))) throw new TargetError(`${fileName} resolves to a production env file. Refusing.`);
   const fileValues = dotenv.parse(fs.readFileSync(envFile));

   const settings = {};
   const source = {};
   for (const key of CHECKED_KEYS) {
      if (hasOwn(env, key)) {
         settings[key] = String(env[key]).trim();
         source[key] = `environment variable ${key}`;
      } else {
         settings[key] = hasOwn(fileValues, key) ? String(fileValues[key]).trim() : '';
         source[key] = `${fileName}: ${key}`;
      }
   }
   const refuse = (key, why) => { throw new TargetError(`${source[key]} ${why}. Refusing.`); };

   if (settings.NODE_ENV.toLowerCase() === 'production') refuse('NODE_ENV', 'is production');

   if (name === 'gate') {
      if (!settings.DB_DEV_HOST) refuse('DB_DEV_HOST', 'is not set');
      for (const key of HOST_KEYS) {
         if (settings[key] && !isGateLoopbackHost(settings[key])) refuse(key, 'is not a loopback host');
      }
      if (!settings.S3_ENDPOINT) refuse('S3_ENDPOINT', 'is not set');
      if (!isLoopbackUrl(settings.S3_ENDPOINT)) refuse('S3_ENDPOINT', 'is not a loopback http(s) URL');
   } else {
      if (!settings.DB_DEV_HOST) refuse('DB_DEV_HOST', 'is not set');
      for (const key of HOST_KEYS) {
         if (settings[key].toLowerCase().includes('rds.amazonaws.com')) refuse(key, 'is an RDS host');
      }
      if (looksLocalHost(settings.DB_DEV_HOST)) refuse('DB_DEV_HOST', 'is a loopback host (that is the gate database)');
      if (!settings.DATABASE_NAME) refuse('DATABASE_NAME', 'is not set');
      // Only the file can allow a ds2_prod* copy name; the caller's shell cannot.
      const allowed = String(fileValues.SHARED_ALLOW_DB_NAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const dbName = settings.DATABASE_NAME.toLowerCase();
      if (dbName === 'ds2_prod') refuse('DATABASE_NAME', 'is the production database name');
      if (dbName.startsWith('ds2_prod') && !allowed.includes(dbName)) {
         refuse('DATABASE_NAME', `looks like a production database name and is not listed in ${fileName}: SHARED_ALLOW_DB_NAMES`);
      }
      if (!settings.S3_BUCKET_NAME) refuse('S3_BUCKET_NAME', 'is not set');
      if (!settings.S3_BUCKET_NAME.endsWith('-local')) refuse('S3_BUCKET_NAME', "does not end in '-local'");
      if (!settings.S3_ENDPOINT) refuse('S3_ENDPOINT', 'is not set');
      let endpoint;
      try {
         endpoint = new URL(settings.S3_ENDPOINT);
      } catch (e) {
         refuse('S3_ENDPOINT', 'is not a URL');
      }
      if (!['http:', 'https:'].includes(endpoint.protocol)) refuse('S3_ENDPOINT', 'is not an http(s) URL');
      if (endpoint.hostname.toLowerCase().endsWith('amazonaws.com')) refuse('S3_ENDPOINT', 'is an AWS endpoint');
   }

   return {
      target: name,
      envFile,
      db: { host: settings.DB_DEV_HOST, port: settings.DB_DEV_PORT || '5432', name: settings.DATABASE_NAME || 'ds2_dev' },
      s3: { endpoint: settings.S3_ENDPOINT, bucket: settings.S3_BUCKET_NAME }
   };
}

// One line: target, DB host:port/name, S3 endpoint origin and bucket. Never passwords, keys or URL userinfo.
function banner(resolved) {
   const label = resolved.target === 'gate' ? 'gate (loopback)' : 'shared (LAN test host)';
   const host = resolved.db.host.includes(':') && !resolved.db.host.startsWith('[') ? `[${resolved.db.host}]` : resolved.db.host;
   return `target: ${label} | db ${host}:${resolved.db.port}/${resolved.db.name} | s3 ${safeOrigin(resolved.s3.endpoint)} bucket ${resolved.s3.bucket || '(unset)'}`;
}

// True when something is already listening on the TCP port (lsof -nP -iTCP:<port> -sTCP:LISTEN -t).
function portListening(port) {
   const res = spawnSync('lsof', ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
   return !res.error && String(res.stdout || '').trim() !== '';
}

// The cloudflared config files (~/.cloudflared/*.yml, *.yaml) that publish localhost:<port> or 127.0.0.1:<port>.
// Returns their paths; empty when none (or no ~/.cloudflared directory).
function portPublishedByTunnel(homeDir, port) {
   const dir = path.join(homeDir, '.cloudflared');
   let names;
   try {
      names = fs.readdirSync(dir);
   } catch (e) {
      return [];
   }
   const re = new RegExp(`(?<![\\w.-])(?:localhost|127\\.0\\.0\\.1):${Number(port)}(?!\\d)`, 'i');
   const hits = [];
   for (const name of names.filter(n => /\.ya?ml$/i.test(n)).sort()) {
      const file = path.join(dir, name);
      let text;
      try {
         text = fs.readFileSync(file, 'utf8');
      } catch (e) {
         continue;
      }
      if (re.test(text)) hits.push(file);
   }
   return hits;
}

// Refuses (TargetError) a port that is already listening, or one a local tunnel publishes unless
// ALLOW_PUBLISHED_PORT=1. Returns the tunnel files that were overridden (empty normally).
function checkPort(port, options = {}) {
   const env = options.env || process.env;
   const homeDir = options.homeDir || os.homedir();
   const listening = options.portListening || portListening;
   if (listening(port)) throw new TargetError(`port ${port} is already listening. Stop that process or pick another port.`);
   const files = portPublishedByTunnel(homeDir, port);
   if (files.length && env.ALLOW_PUBLISHED_PORT !== '1') {
      throw new TargetError(`port ${port} is published by a local tunnel (${files.join(', ')}). Pick another port.`);
   }
   return files;
}

module.exports = {
   TARGETS, TargetError, resolveTarget, banner, isLoopbackUrl, isGateLoopbackHost, looksLocalHost,
   portListening, portPublishedByTunnel, checkPort
};

if (require.main === module) {
   const args = process.argv.slice(2);
   if (args[0] === '--check-port') {
      try {
         const overridden = checkPort(args[1]);
         if (overridden.length) console.error(`test target: ALLOW_PUBLISHED_PORT=1: port ${args[1]} is published by a local tunnel; starting anyway.`);
      } catch (e) {
         if (!(e instanceof TargetError)) throw e;
         console.error(`test target: ${e.message}`);
         process.exit(2);
      }
      process.exit(0);
   }
   const name = args.find(a => !a.startsWith('--'));
   try {
      const resolved = resolveTarget(name);
      console.log(args.includes('--env-file') ? resolved.envFile : banner(resolved));
   } catch (e) {
      if (!(e instanceof TargetError)) throw e;
      console.error(`test target: ${e.message}`);
      process.exit(2);
   }
}
