'use strict';
const knex = require('knex');

async function createAppDb(ownerDb, env = process.env) {
   const { DS2_TEST_APP_DB_USER: user, DS2_TEST_APP_DB_PASSWORD: password } = env;
   if (user === undefined && password === undefined) return ownerDb;
   if (!user || !password) throw new Error('Set both DS2_TEST_APP_DB_USER and DS2_TEST_APP_DB_PASSWORD.');
   const { client, connection, pool } = ownerDb.client.config;
   if (user === connection.user) throw new Error('Use a separate app login for role tests.');

   const appDb = knex({ client, connection: { ...connection, user, password }, pool });
   try {
      const { rows: [identity] } = await appDb.raw('SELECT current_user AS role, session_user AS login, current_database() AS db');
      if (identity.role !== user || identity.login !== user || identity.db !== connection.database) {
         throw new Error('Unexpected app login, effective role or database.');
      }
      return appDb;
   } catch (error) {
      await appDb.destroy();
      throw error;
   }
}

async function closeDbs(ownerDb, appDb) {
   if (appDb && appDb !== ownerDb) await appDb.destroy();
   if (ownerDb) await ownerDb.destroy();
}

module.exports = { createAppDb, closeDbs };
