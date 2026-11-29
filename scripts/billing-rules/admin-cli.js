'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { parseArgs } = require('util');
const { makeDb } = require('../_db');
const { id, text } = require('../../src/utils/ledgerAction');
const audit = require('../../src/utils/auditContext');
const { isAdmin } = require('../../src/endpoints/auth/jwt-auth');

const string = { type: 'string' };
function parseOptions(args, env, extra = {}) {
   const { values } = parseArgs({ args, options: {
      account: string, business: string, actor: string, reason: string, out: string,
      apply: { type: 'boolean', default: false }, 'i-am-applying-to-production': { type: 'boolean' }, ...extra
   } });
   const { DS2_ENV_FILE: envFile, DATABASE_NAME: database } = env;
   if (!envFile?.trim() || !database?.trim() || !values.out?.trim()) throw new Error('Specify DS2_ENV_FILE, DATABASE_NAME and --out PATH.');
   const approved = values['i-am-applying-to-production'];
   if (values.apply && !approved && (path.basename(path.resolve(envFile)) === '.env.prod' || database === 'ds2_prod')) {
      throw new Error('Production apply requires --i-am-applying-to-production.');
   }
   if (!values.account) throw new Error('--account is required.');
   if (!values.business?.trim()) throw new Error('--business is required.');
   if (values.apply && !values.actor) throw new Error('--actor is required with --apply.');
   const reason = text(values.reason, '--reason', 500);
   if (reason.length < 3) throw new Error('--reason must be at least 3 characters.');
   return { ...values, envFile, database, approved, reason, accountId: id(values.account),
      actorId: values.actor === undefined ? null : id(values.actor) };
}

// Use a single snapshot for a preview. Writers take the usual account audit lock
// before reading permissions or planning any changes, including job-type creation.
function targetTransaction(db, options, source, write, fn) {
   const { accountId, actorId, business } = options;
   const context = { accountId, source, correlationId: randomUUID() };
   return audit.storage.run(context, () => db.transaction(async trx => {
      if (!write) await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (options.apply && accountId === 1 && !options.approved && await trx('accounts').whereNot('account_id', 1).first('account_id')) {
         throw new Error('Shared database account 1 apply requires --i-am-applying-to-production.');
      }
      let user;
      if (actorId != null) {
         user = await trx('users').where({ account_id: accountId, user_id: actorId, is_user_active: true })
            .first('account_id', 'user_id', 'access_level');
         if (!isAdmin(user)) throw new Error('--actor must be an active Admin or Super Admin in the selected account.');
      }
      const entities = await trx('billing_entities').where({ account_id: accountId, name: business })
         .select('billing_entity_id', 'name', 'default_job_type_id').limit(2);
      if (entities.length !== 1) throw new Error('--business must match exactly one billing entity in the selected account.');
      return audit.storage.run({ ...context, user }, () => fn(trx, entities[0]));
   }));
}

async function runCli(parse, run) {
   const options = parse(process.argv.slice(2), process.env);
   const db = makeDb({ envFile: options.envFile, database: options.database });
   try {
      // The re-check's internal-customer resolver uses policy from this env file.
      if (require('dotenv').config({ path: options.envFile }).error) throw new Error('Unable to load the explicit environment file.');
      // Check the report destination before the first write transaction.
      fs.closeSync(fs.openSync(options.out, 'a', 0o600));
      const report = await run(db, options);
      fs.writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify(report.counts));
      if (report.counts.errors) process.exitCode = 1;
   } finally {
      await db.destroy();
   }
}

module.exports = { parseOptions, targetTransaction, runCli };
