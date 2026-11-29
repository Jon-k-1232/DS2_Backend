'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../endpoints/billingReview/_stubDb');
const { fixture } = require('../endpoints/billingRules/_fixture');
const script = require('../../scripts/billing-rules/set-billability-rule');
const audit = require('../../src/utils/auditContext');

const env = { DS2_ENV_FILE: '.env.local', DATABASE_NAME: 'copy' };
const base = ['--account', '9001', '--business', 'Default', '--reason', 'Owner decision', '--out', 'report.json'];
const write = ['--actor', '7', '--apply'];
const target = (kind, subject, billable) => ['--kind', kind, '--subject', subject, '--billable', billable];
const args = [...base, ...target('work_description', 'Consulting', 'false')];
const subjects = [['work_description', 'Consulting'], ['job_type', 'Annual'], ['job_category', 'Accounts']];

// The billingRules fixture plus an Admin, wrapped so the real updateRule can run on the
// in-memory stub: adds trx.fn.now(), insert().onConflict().merge().returning(), and
// records every audit-reason set_config with the audit user active at that moment.
function setup(rules, unlisted) {
   const stub = fixture(rules, unlisted);
   stub._store.users = [{ account_id: 9001, user_id: 7, is_user_active: true, access_level: 'Admin' }];
   const reasons = [];
   const wrap = trx => {
      const handle = name => {
         const builder = trx(name);
         const insert = builder.insert;
         builder.insert = row => ({ onConflict: columns => ({ merge: changes => ({ returning: async () => {
            const key = Object.fromEntries(columns.map(c => [c, row[c]]));
            return await trx(name).where(key).first() ? trx(name).where(key).update(changes).returning() : insert(row).returning();
         } }) }) });
         return builder;
      };
      return Object.assign(handle, {
         isTransaction: true,
         fn: { now: () => trx.raw('now()') },
         raw: (sql, bindings) => {
            if (/set_config\('app\.audit_reason'/.test(sql)) reasons.push({ reason: bindings[0], user: audit.storage.getStore()?.user?.user_id });
            return trx.raw(sql, bindings);
         },
         transaction: cb => trx.transaction(inner => cb(wrap(inner)))
      });
   };
   const db = { transaction: cb => stub.transaction(trx => cb(wrap(trx))) };
   return { db, tables: stub._store, reasons };
}

describe('set-billability-rule CLI', () => {
   it('parses the rule options and refuses bad or missing values', () => {
      assert.deepEqual([true, false, null], ['true', 'false', 'clear'].map(v =>
         script.parseOptions([...base, ...target('job_type', 'Annual', v)], env).isBillable));
      const options = script.parseOptions(args, env);
      assert.equal(options.apply, false);
      assert.equal(options.kind, 'work_description');
      assert.equal(options.subject, 'Consulting');
      for (const flag of ['--kind', '--subject', '--billable']) {
         const i = args.indexOf(flag);
         assert.throws(() => script.parseOptions(args.filter((_, j) => j !== i && j !== i + 1), env), new RegExp(flag));
      }
      for (const [flag, value] of [['--kind', 'customer'], ['--subject', ' '], ['--billable', 'no'], ['--billable', 'True']]) {
         assert.throws(() => script.parseOptions([...args, flag + '=' + value], env), new RegExp(flag));
      }
      assert.throws(() => script.parseOptions([...args, '--apply'], env), /--actor/);
   });

   it('requires production acknowledgement to apply, for either production selector and shared account 1', async () => {
      for (const production of [{ ...env, DS2_ENV_FILE: 'configs/.env.prod' }, { ...env, DATABASE_NAME: 'ds2_prod' }]) {
         assert.equal(script.parseOptions(args, production).apply, false);
         assert.throws(() => script.parseOptions([...args, ...write], production), /--i-am-applying-to-production/);
         assert.equal(script.parseOptions([...args, ...write, '--i-am-applying-to-production'], production).actorId, 7);
      }
      const shared = buildStubDb({ accounts: [{ account_id: 1 }, { account_id: 2 }], billability_rules: [] });
      const options = script.parseOptions([...args.map(a => a === '9001' ? '1' : a), ...write], env);
      await assert.rejects(script.run(shared, options), /--i-am-applying-to-production/);
      assert.deepEqual(shared._store.billability_rules, []);
   });

   it('dry run reads in a read-only snapshot, writes nothing and previews the change', async () => {
      const { db, tables, reasons } = setup();
      const before = structuredClone(tables);
      const report = await script.run(db, script.parseOptions(args, env));
      assert.deepEqual(tables, before);
      assert.deepEqual(reasons, []);
      assert.deepEqual(report, { account_id: 9001, billing_entity_id: 1, business: 'Default', bill_unlisted_work: true,
         subject_kind: 'work_description', subject_id: 2, subject_label: 'Consulting', subject_active: true, requested: false,
         before: null, after: false, effective_before: true, effective_after: false, actor_user_id: null,
         reason: 'Owner decision', dry_run: true, counts: { rules_to_change: 1 } });
   });

   it('apply sets false through the audited service, then clear deletes it, then a rerun is a no-op', async () => {
      const { db, tables, reasons } = setup();
      const set = await script.run(db, script.parseOptions([...args, ...write], env));
      assert.deepEqual(tables.billability_rules.map(({ created_at, updated_at, ...r }) => r), [{ account_id: 9001, billing_entity_id: 1,
         subject_kind: 'work_description', subject_id: 2, is_billable: false, created_by_user_id: 7, updated_by_user_id: 7 }]);
      assert.deepEqual(reasons, [{ reason: 'Owner decision', user: 7 }]);
      assert.deepEqual([set.before, set.after, set.effective_before, set.effective_after, set.dry_run, set.counts],
         [null, false, true, false, false, { rules_changed: 1 }]);

      const clear = [...base, ...target('work_description', 'Consulting', 'clear'), ...write];
      const cleared = await script.run(db, script.parseOptions(clear, env));
      assert.deepEqual(tables.billability_rules, []);
      assert.equal(reasons.length, 2);
      assert.deepEqual([cleared.before, cleared.after, cleared.effective_before, cleared.effective_after, cleared.counts],
         [false, null, false, true, { rules_changed: 1 }]);

      const rerun = await script.run(db, script.parseOptions(clear, env));
      assert.deepEqual([rerun.before, rerun.after, rerun.counts], [null, null, { rules_changed: 0 }]);
      assert.equal(reasons.length, 2);
   });

   it('dry-run preview matches what the service reports after apply, for every kind and value', async () => {
      for (const unlisted of [true, false]) {
         for (const rules of [[], [['job_category', 5, false], ['work_description', 2, true], ['job_type', 4, true]]]) {
            for (const [kind, label] of subjects) {
               for (const value of ['true', 'false', 'clear']) {
                  const { db } = setup(rules, unlisted);
                  const input = [...base, ...target(kind, label, value)];
                  const preview = await script.run(db, script.parseOptions(input, env));
                  const applied = await script.run(db, script.parseOptions([...input, ...write], env));
                  const pick = r => [r.before, r.after, r.effective_before, r.effective_after];
                  assert.deepEqual(pick(preview), pick(applied), JSON.stringify({ unlisted, rules, kind, value }));
               }
            }
         }
      }
   });

   it('refuses an unknown, differently cased or ambiguous subject without writing', async () => {
      for (const [subject, extra] of [['Nope'], ['consulting'], ['Consulting ', null], ['Consulting', true]]) {
         const { db, tables } = setup();
         if (extra) tables.customer_general_work_descriptions.push({ ...tables.customer_general_work_descriptions[0], general_work_description_id: 12 });
         const before = structuredClone(tables);
         const input = [...base, ...target('work_description', subject, 'false'), ...write];
         await assert.rejects(script.run(db, script.parseOptions(input, env)), /--subject must match exactly one/);
         assert.deepEqual(tables, before);
      }
      const { db, tables } = setup();
      tables.customer_job_types[0].account_id = 9002;
      await assert.rejects(script.run(db, script.parseOptions([...base, ...target('job_type', 'Annual', 'false'), ...write], env)), /found 0/);
   });

   it('refuses a missing, inactive, foreign or non-admin actor without writing', async () => {
      for (const user of [null, { is_user_active: false }, { account_id: 8 }, { access_level: 'Manager' }]) {
         const { db, tables, reasons } = setup();
         if (user) Object.assign(tables.users[0], user);
         else tables.users = [];
         await assert.rejects(script.run(db, script.parseOptions([...args, ...write], env)), /--actor/);
         assert.deepEqual(tables.billability_rules, []);
         assert.deepEqual(reasons, []);
      }
   });
});
