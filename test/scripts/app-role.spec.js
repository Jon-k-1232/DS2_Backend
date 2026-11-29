'use strict';
const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const PgClient = require('knex/lib/dialects/postgres');
const { createAppDb, closeDbs } = require('../integration/_app-db');

describe('application database role', () => {
   it('limits current and future grants to the runtime privileges', () => {
      const sql = ['app-role.sql', 'app-grants.sql'].map(file =>
         fs.readFileSync(path.resolve(__dirname, '../../scripts/db', file), 'utf8').replace(/--[^\n]*/g, '')
      ).join('\n');
      const grants = Array.from(sql.matchAll(/\bGRANT\s+([\w\s,]+?)\s+ON\b/gi),
         match => match[1].replace(/\s+/g, ' ').trim().toUpperCase());
      expect(sql.match(/\bGRANT\b/gi)).to.have.lengthOf(grants.length);
      expect(grants.sort()).to.deep.equal([
         'CONNECT', 'USAGE', 'SELECT, INSERT, UPDATE, DELETE', 'USAGE, SELECT, UPDATE', 'EXECUTE',
         'SELECT, INSERT, UPDATE, DELETE', 'USAGE, SELECT, UPDATE', 'EXECUTE'
      ].sort());
      expect(sql).not.to.match(/\b(?:OWNER\s+TO|REASSIGN\s+OWNED|WITH\s+GRANT\s+OPTION|SUPERUSER|CREATEROLE|CREATEDB|BYPASSRLS|REPLICATION)\b/i);
   });

   it('keeps the original fixture pool when role testing is off', async () => {
      const owner = {};
      expect(await createAppDb(owner, {})).to.equal(owner);
   });

   it('rejects partial credentials and the fixture login before connecting', async () => {
      const owner = { client: { config: { connection: { user: 'fixture' } } } };
      for (const [env, message] of [
         [{ DS2_TEST_APP_DB_USER: 'runtime' }, /Set both/],
         [{ DS2_TEST_APP_DB_PASSWORD: 'test-only' }, /Set both/],
         [{ DS2_TEST_APP_DB_USER: 'fixture', DS2_TEST_APP_DB_PASSWORD: 'test-only' }, /separate app login/]
      ]) {
         await require('assert').rejects(createAppDb(owner, env), message);
      }
   });

   it('uses a separate login on the same target without inheriting fixture behavior', async () => {
      // Resolve the identity probe locally. Any actual connection attempt is a test failure.
      class OfflinePg extends PgClient {
         acquireRawConnection() { throw new Error('Unexpected connection attempt'); }
         raw() {
            const { user, database } = this.connectionSettings;
            return { rows: [{ role: user, login: user, db: database }] };
         }
      }
      const connection = { host: 'example.invalid', port: 4321, database: 'scratch', user: 'fixture', ssl: false };
      const owner = { client: { config: { client: OfflinePg, connection, entityFixtures: true, pool: { min: 0, max: 2 } } } };
      const app = await createAppDb(owner, { DS2_TEST_APP_DB_USER: 'runtime', DS2_TEST_APP_DB_PASSWORD: 'test-only' });
      try {
         expect(app.client.config.connection).to.deep.include({ ...connection, user: 'runtime' });
         expect(app.client.config.entityFixtures).to.be.undefined;
         expect(connection.user).to.equal('fixture');
      } finally { await closeDbs(null, app); }
   });
});
