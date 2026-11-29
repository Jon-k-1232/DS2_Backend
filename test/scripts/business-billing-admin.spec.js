'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../endpoints/billingReview/_stubDb');
const work = require('../../scripts/billing-rules/mark-business-work-nonbillable');
const defaults = require('../../scripts/billing-rules/set-business-default-job-type');
const recheck = require('../../src/endpoints/billingRules/recheck');
const transactions = require('../../src/endpoints/transactions/sharedTransactionFunctions');
const jobTypes = require('../../src/endpoints/jobType/jobType-service');
const billingRules = require('../../src/endpoints/billingRules/billingRules-service');
const audit = require('../../src/utils/auditContext');

const env = { DS2_ENV_FILE: '.env.local', DATABASE_NAME: 'copy' };
const args = ['--account', '3', '--business', 'KFA', '--reason', 'Owner decision', '--out', 'report.json'];
const write = ['--actor', '7', '--apply'];

for (const [name, script] of Object.entries({ work, defaults })) {
   describe(name + ' CLI', () => {
      it('defaults to preview and requires explicit target, output, reason and valid IDs', () => {
         assert.equal(script.parseOptions(args, env).apply, false);
         for (let i = 0; i < args.length; i += 2) {
            assert.throws(() => script.parseOptions(args.filter((_, j) => j !== i && j !== i + 1), env));
         }
         for (const [option, value] of [['--reason', ' ab '], ['--reason', 'x'.repeat(501)], ['--business', ' '],
            ['--out', ''], ['--account', '0'], ['--account', '1e2'], ['--actor', '-1']]) {
            assert.throws(() => script.parseOptions([...args, option + '=' + value], env));
         }
         for (const key of Object.keys(env)) assert.throws(() => script.parseOptions(args, { ...env, [key]: '' }));
         assert.throws(() => script.parseOptions([...args, '--apply'], env), /--actor/);
      });

      it('requires explicit production acknowledgement on apply for either production selector', () => {
         for (const production of [{ ...env, DS2_ENV_FILE: 'configs/.env.prod' }, { ...env, DATABASE_NAME: 'ds2_prod' }]) {
            assert.equal(script.parseOptions(args, production).apply, false);
            assert.throws(() => script.parseOptions([...args, ...write], production), /--i-am-applying-to-production/);
            assert.equal(script.parseOptions([...args, ...write, '--i-am-applying-to-production'], production).actorId, 7);
         }
      });
   });
}

function fixture() {
   const db = buildStubDb({
      billing_entities: [{ account_id: 3, name: 'KFA', billing_entity_id: 5, default_job_type_id: null }],
      users: [{ account_id: 3, user_id: 7, is_user_active: true, access_level: 'Super Admin' }],
      customers: [{ account_id: 3, customer_id: 20 }],
      customer_job_categories: [{ account_id: 3, customer_job_category: 'Securities', customer_job_category_id: 30, billing_entity_id: 5 }],
      customer_job_types: []
   });
   return { db, tables: db._store };
}

describe('business billing operations', () => {
   const originals = [];
   function stub(object, key, value) {
      originals.push([object, key, object[key]]);
      object[key] = value;
   }
   afterEach(() => { while (originals.length) { const [obj, key, original] = originals.pop(); obj[key] = original; } });

   const row = (transactionId, effectiveEntityId, reasons, wrong = false) =>
      ({ transactionId, effectiveEntityId, reasons, wrong, amount: '0.10', customerId: 20 });
   const tracker = 'Tracker business KFA: not billable there';
   it('selects only exact tracker reasons or effective-entity matches among the re-check candidates', async () => {
      const rows = [row(1, 9, ['Unlisted work', tracker]), row(2, 5, ['Job category: Securities']),
         row(3, 5, [], true), row(4, 9, [tracker + ' too']), row(5, 9, ['Job type: KFA'], true),
         row(6, 9, ['Tracker business KFA West: not billable there']), row(7, 5, [tracker])];
      stub(recheck, 'candidates', async (_db, accountId, entityId, transactionId, options) => {
         assert.equal(accountId, 3);
         assert.equal(entityId, null);
         assert.equal(transactionId, undefined);
         assert.equal(options.includeEffectiveEntity, true);
         return rows;
      });
      const report = await work.run(fixture().db, work.parseOptions(args, env));
      assert.deepEqual(report.lines.map(l => [l.transaction_id, l.status]),
         [[1, 'planned'], [2, 'planned'], [3, 'wrongBusiness'], [7, 'planned']]);
      assert.deepEqual(report.counts, { found: 4, applied: 0, skipped: 1, errors: 0 });
      assert.equal(report.total_amount, 0.4);
   });

   it('re-selects under the ledger lock and only sends still-eligible lines to the transaction core', async () => {
      const found = Array.from({ length: 8 }, (_, i) => row(i + 1, 9, [tracker], i === 0));
      const current = [null, null, row(3, 9, ['Unlisted work']), row(4, 5, [], true),
         { ...found[4], customerId: 21 }, { ...found[5], amount: '0.29' }, found[6], found[7]];
      const { db } = fixture();
      const checked = [], attempted = [];
      stub(recheck, 'candidates', async (trx, _account, _entity, txId) => {
         if (!txId) return found;
         const lock = db._calls.queries.at(-1);
         assert.equal(lock.table, 'customers');
         assert.equal(lock.forUpdate, true);
         assert.deepEqual(lock.filters, [{ account_id: 3, customer_id: 20 }]);
         checked.push(txId);
         return current[txId - 1] ? [current[txId - 1]] : [];
      });
      stub(transactions, 'updateTransactionCore', async (trx, input) => {
         assert.equal(audit.storage.getStore().reason, 'Owner decision');
         assert.equal(audit.storage.getStore().user.user_id, 7);
         assert.equal(input.markNotBillable, true);
         assert.equal(input.actorId, 7);
         assert.equal(input.accountId, 3);
         assert.equal(input.transaction.customerID, 20);
         attempted.push(input.transaction.transactionID);
         if (input.transaction.transactionID === 7) throw Object.assign(new Error('Locked retainer.'), { statusCode: 409 });
      });
      const report = await work.run(db, work.parseOptions([...args, ...write], env));
      assert.deepEqual(checked, [2, 3, 4, 5, 6, 7, 8]);
      assert.deepEqual(attempted, [6, 7, 8]);
      assert.deepEqual(report.lines.map(l => l.status), ['wrongBusiness', 'changed', 'changed', 'wrongBusiness', 'changed', 'applied', 'error', 'applied']);
      assert.equal(report.lines[6].message, 'Locked retainer.');
      assert.deepEqual(report.counts, { found: 8, applied: 2, skipped: 6, errors: 1 });
      assert.deepEqual(report.per_client, [{ customer_id: 20, found: 8, applied: 2, skipped: 6, total_amount: 0.8, applied_amount: 0.39 }]);
   });

   it('rejects a missing, inactive, foreign or non-admin actor and missing or ambiguous business', async () => {
      const opts = work.parseOptions([...args, ...write], env);
      for (const user of [null, { is_user_active: false }, { account_id: 8 }, { access_level: 'Manager' }]) {
         const { db, tables } = fixture();
         if (user) Object.assign(tables.users[0], user);
         else tables.users = [];
         await assert.rejects(work.run(db, opts), /--actor/);
      }
      for (const n of [0, 2]) {
         const { db, tables } = fixture();
         tables.billing_entities = Array(n).fill(tables.billing_entities[0]);
         await assert.rejects(work.run(db, opts), /--business/);
      }
   });

   it('previews, creates through both services with audit context, and reruns without writes', async () => {
      const { db, tables } = fixture();
      const options = defaults.parseOptions(args, env);
      const preview = await defaults.run(db, options);
      assert.deepEqual(preview.counts, { job_types_to_create: 1, defaults_to_set: 1 });
      assert.equal(preview.job_type_id, null);
      let created = 0, updated = 0;
      stub(jobTypes, 'createJobType', async (trx, data) => {
         created++;
         assert.equal(data.job_description, 'Advisory Services');
         assert.equal(data.is_job_type_active, true);
         assert.equal(data.created_by_user_id, 7);
         assert.equal(audit.storage.getStore().reason, options.reason);
         const type = { ...data, job_type_id: 41 };
         tables.customer_job_types.push(type);
         return type;
      });
      stub(billingRules, 'updateEntity', async (trx, accountId, actorId, body) => {
         updated++;
         assert.equal(accountId, 3);
         assert.equal(actorId, 7);
         assert.equal(audit.storage.getStore().user.user_id, 7);
         assert.deepEqual(body, { entityId: 5, defaultJobTypeId: 41, reason: options.reason });
         tables.billing_entities[0] = { ...tables.billing_entities[0], default_job_type_id: 41 };
      });
      const apply = defaults.parseOptions([...args, ...write], env);
      assert.deepEqual((await defaults.run(db, apply)).counts, { job_types_created: 1, defaults_set: 1 });
      assert.deepEqual((await defaults.run(db, apply)).counts, { job_types_created: 0, defaults_set: 0 });
      assert.deepEqual([created, updated], [1, 1]);
   });

   it('reuses an exact active type from the selected account and category', async () => {
      const { db, tables } = fixture();
      const type = { account_id: 3, customer_job_category_id: 30, job_description: 'Advisory Services', is_job_type_active: true };
      tables.customer_job_types = [
         { ...type, job_type_id: 1, is_job_type_active: false }, { ...type, job_type_id: 2, account_id: 8 },
         { ...type, job_type_id: 3, customer_job_category_id: 31 }, { ...type, job_type_id: 4, job_description: 'advisory services' },
         { ...type, job_type_id: 5 }
      ];
      const preview = await defaults.run(db, defaults.parseOptions(args, env));
      assert.deepEqual(preview.counts, { job_types_to_create: 0, defaults_to_set: 1 });
      assert.equal(preview.job_type_id, 5);
      assert.equal(tables.billing_entities[0].default_job_type_id, null);
   });

   it('rolls back type creation when the entity service refuses the default', async () => {
      const { db, tables } = fixture();
      stub(jobTypes, 'createJobType', async (trx, fields) => {
         const type = { ...fields, job_type_id: 41 };
         await trx('customer_job_types').insert(type);
         return type;
      });
      stub(billingRules, 'updateEntity', async () => { throw new Error('Default refused'); });
      await assert.rejects(defaults.run(db, defaults.parseOptions([...args, ...write], env)), /Default refused/);
      assert.deepEqual(tables.customer_job_types, []);
      assert.equal(tables.billing_entities[0].default_job_type_id, null);
   });

   it('validates category and type names and refuses a missing, ambiguous or foreign-owned category', async () => {
      for (const flag of ['--category-name', '--job-type-name']) {
         assert.throws(() => defaults.parseOptions([...args, flag, ' '], env));
      }
      for (const categories of [[], [{}, {}], [{ billing_entity_id: 10 }]]) {
         const { db, tables } = fixture();
         tables.customer_job_categories = categories.map(c => ({ ...tables.customer_job_categories[0], ...c }));
         await assert.rejects(defaults.run(db, defaults.parseOptions(args, env)), /category/i);
      }
   });
});
