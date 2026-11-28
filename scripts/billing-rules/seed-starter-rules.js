'use strict';
const fs = require('fs');
const { parseArgs } = require('util');
const { makeDb } = require('../_db');
const { loadInternalCustomerIds } = require('../../src/endpoints/timesheets/internal-customers');
const { csvRow } = require('../../src/endpoints/analytics/csv-util');
const { id } = require('../../src/utils/ledgerAction');

const keywords = /\b(?:pto|sick|vacation|holiday|lunch|personal appointment|(?:office )?staff meeting|training|professional development|time sheet|time tracker|post office|office supplies|computer maintenance)s?\b/i;

async function proposals(trx, accountId) {
   const account = { account_id: accountId };
   const rows = table => trx(table).where(account);
   const entities = await rows('billing_entities').orderBy('billing_entity_id');
   const defaultEntity = entities.find(e => e.is_default);
   if (!defaultEntity) throw new Error('No default billing entity for the selected account.');
   function uniqueBusiness(pattern) {
      const matches = entities.filter(e => pattern.test(e.name));
      if (matches.length > 1) throw new Error('Ambiguous starter business: ' + pattern);
      return matches[0];
   }
   const kfa = uniqueBusiness(/^kimmel financial/i);
   const insurance = uniqueBusiness(/\binsurance\b/i);
   const owners = { accounting: defaultEntity, securities: kfa, insurance };
   const rules = new Map((await rows('billability_rules')).map(r =>
      [[r.billing_entity_id, r.subject_kind, r.subject_id].join('/'), r.is_billable]));
   const result = [];
   function propose(kind, subjectId, label, entity, value, evidence, current) {
      const status = current === value ? 'unchanged' : current != null && kind !== 'bill_unlisted_work' ? 'kept existing' : 'proposed';
      result.push({ kind, id: subjectId, label, entity, value, evidence, status });
   }
   if (kfa) propose('bill_unlisted_work', kfa.billing_entity_id, kfa.name, kfa, false,
      'Kimmel Financial allowlist', kfa.bill_unlisted_work);

   for (const cat of await rows('customer_job_categories').orderBy('customer_job_category_id')) {
      const name = cat.customer_job_category.trim().toLowerCase();
      const owner = Object.hasOwn(owners, name) ? owners[name] : null;
      if (owner === undefined) throw new Error('Missing business for category: ' + cat.customer_job_category);
      propose('category_owner', cat.customer_job_category_id, cat.customer_job_category, owner,
         owner?.billing_entity_id ?? null, 'Starter category owner', cat.billing_entity_id);
   }

   const internal = await loadInternalCustomerIds(trx, accountId);
   // Without INTERNAL_CUSTOMER_IDS the resolver may miss one of the firm's own
   // clients, whose years of internal "billable" time skew the history (checked on
   // the 2026-11-28 production copy: client 6 hid Phone Call, Billing and Training).
   const historyOk = Boolean(process.env.INTERNAL_CUSTOMER_IDS && process.env.INTERNAL_CUSTOMER_IDS.trim());
   if (!historyOk) console.warn('INTERNAL_CUSTOMER_IDS is not set: skipping history-based proposals (keyword proposals still run).');
   const samples = !historyOk ? [] : await rows('customer_transactions')
      .where('transaction_date', '<', trx.raw("date_trunc('year', current_date)"))
      .whereNotIn('customer_id', [...internal]).groupBy('general_work_description_id')
      .select('general_work_description_id', trx.raw('count(*) AS samples, count(*) FILTER (WHERE is_transaction_billable) AS billed'))
      .havingRaw('count(*) >= 5 AND 2 * count(*) FILTER (WHERE is_transaction_billable) < count(*)');
   const history = new Map(samples.map(r => [r.general_work_description_id, r]));
   const catalogs = [
      ['work_description', 'customer_general_work_descriptions', 'general_work_description_id', 'general_work_description'],
      ['job_type', 'customer_job_types', 'job_type_id', 'job_description']
   ];
   for (const [kind, table, pk, label] of catalogs) {
      for (const row of await rows(table).orderBy(pk)) {
         const match = keywords.exec(row[label]);
         const sample = kind === 'work_description' && history.get(row[pk]);
         for (const entity of entities) {
            const evidence = [];
            if (match) evidence.push('Keyword: ' + match[0]);
            if (sample && entity.is_default) evidence.push('Before current year: ' + sample.billed + '/' + sample.samples + ' billable');
            if (evidence.length) propose(kind, row[pk], row[label], entity, false, evidence.join('. '),
               rules.get([entity.billing_entity_id, kind, row[pk]].join('/')));
         }
      }
   }
   return result;
}

async function applyProposal(trx, accountId, p) {
   if (p.status !== 'proposed') return;
   const account = { account_id: accountId };
   if (p.kind === 'bill_unlisted_work') {
      await trx('billing_entities').where(account).where({ billing_entity_id: p.id, bill_unlisted_work: true })
         .update({ bill_unlisted_work: false, version: trx.raw('version + 1'), updated_at: trx.fn.now() });
   } else if (p.kind === 'category_owner') {
      await trx('customer_job_categories').where(account).where({ customer_job_category_id: p.id })
         .whereNull('billing_entity_id').update({ billing_entity_id: p.value });
   } else {
      await trx('billability_rules').insert({ ...account, billing_entity_id: p.entity.billing_entity_id,
         subject_kind: p.kind, subject_id: p.id, is_billable: p.value })
         .onConflict(['account_id', 'billing_entity_id', 'subject_kind', 'subject_id']).ignore();
   }
}

async function main() {
   const { values } = parseArgs({ options: {
      apply: { type: 'boolean' }, 'i-am-applying-to-production': { type: 'boolean' },
      account: { type: 'string', default: '1' }, out: { type: 'string' }
   } });
   const { DS2_ENV_FILE, DATABASE_NAME } = process.env;
   if (!DS2_ENV_FILE?.trim() || !DATABASE_NAME?.trim() || !values.out) {
      throw new Error('Specify DS2_ENV_FILE, DATABASE_NAME and --out PATH.');
   }
   const accountId = id(values.account);
   const approved = values['i-am-applying-to-production'];
   if (values.apply && DATABASE_NAME === 'ds2_prod' && !approved) throw new Error('Production apply requires --i-am-applying-to-production.');
   const db = makeDb({ envFile: DS2_ENV_FILE, database: DATABASE_NAME });
   try {
      // makeDb reads connection settings separately. Load the same file for internal-client policy.
      const config = require('dotenv').config({ path: DS2_ENV_FILE });
      if (config.error) throw new Error('Unable to load the explicit environment file.');
      await db.transaction(async trx => {
         await trx.raw(values.apply ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         if (values.apply) {
            await trx.raw('SELECT pg_advisory_xact_lock(260026, ?::integer)', [accountId]);
            if (accountId === 1 && !approved && await trx('accounts').whereNot('account_id', 1).first('account_id')) {
               throw new Error('Shared database account 1 apply requires --i-am-applying-to-production.');
            }
            await trx.raw("SELECT set_config('app.audit_source', 'script/seed-starter-rules', true), set_config('app.audit_reason', 'Apply billing rule starter values', true)");
         }
         const plan = await proposals(trx, accountId);
         const csv = [['kind', 'id', 'label', 'business', 'proposed value', 'evidence', 'status'],
            ...plan.map(p => [p.kind, p.id, p.label, p.entity?.name, p.value, p.evidence, p.status])];
         fs.writeFileSync(values.out, csv.map(csvRow).join('\n') + '\n');
         if (values.apply) for (const p of plan) await applyProposal(trx, accountId, p);
      });
   } finally {
      await db.destroy();
   }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
