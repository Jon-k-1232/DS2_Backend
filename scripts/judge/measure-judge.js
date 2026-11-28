'use strict';

const { makeDb } = require('../_db');
const columns = { customer: 'customer_id', job: 'customer_job_id',
   work_type: 'general_work_description_id', billable: 'is_transaction_billable' };

function proposed(row, corrections) {
   const basis = row.ai_payload?.judge_basis || {};
   const values = {};
   for (const [field, col] of Object.entries(columns)) {
      const edit = corrections.find(r => r.field_name === col); // earliest edit restores the original
      let value = Object.hasOwn(basis, col) ? basis[col] : edit ? edit.original_value :
         (field === 'customer' ? row.suggested_customer_id : field === 'work_type' ? row.suggested_work : null) ?? row[col];
      if (value != null) value = field === 'billable' ? String(value) === 'true' : Number(value);
      values[col] = value;
   }
   return values;
}

async function sample(db, limit) {
   return db('timesheet_entries as e')
      .join('ai_time_tracker_transaction_suggestions as s', 's.timesheet_entry_id', 'e.timesheet_entry_id')
      .joinRaw(`JOIN LATERAL (
         SELECT t.* FROM customer_transactions t WHERE t.account_id=e.account_id AND
            (t.source_timesheet_entry_id=e.timesheet_entry_id OR
             (t.source_timesheet_entry_id IS NULL AND EXISTS (SELECT 1 FROM ai_category_training_examples x
              WHERE x.account_id=e.account_id AND x.transaction_id=t.transaction_id AND x.timesheet_entry_id=e.timesheet_entry_id)))
         ORDER BY (t.source_timesheet_entry_id IS NOT NULL) DESC, t.transaction_id DESC LIMIT 1
      ) t ON true`)
      .leftJoin('billing_entities as b', 'b.billing_entity_id', 'e.billing_entity_id')
      .where({ 'e.is_processed': true, 'e.is_deleted': false }).whereIn('s.status', ['applied', 'auto_applied'])
      .select('e.account_id', 'e.timesheet_entry_id', 'e.notes', 'e.category', 'e.duration', 'e.entity',
         'e.first_name', 'e.last_name', 'e.company_name', 'e.employee_name', 'e.billing_entity_id',
         'b.name as business', 's.ai_payload', 's.suggested_customer_id', 's.suggested_general_work_description_id as suggested_work',
         't.transaction_id', ...Object.values(columns).map(col => 't.' + col))
      .orderBy('t.transaction_id', 'desc').limit(limit);
}

async function replayInput(db, row) {
   const { judgeHistory } = require('../../src/ai_integrations/customerHistoricalPatterns');
   const { resolveRuleBillability } = require('../../src/endpoints/billingRules/billingRules-service');
   const account = { account_id: row.account_id };
   const corrections = await db('ai_reviewer_corrections').where(account)
      .where(q => q.where('transaction_id', row.transaction_id).orWhere(function () {
         this.whereNull('transaction_id').where('timesheet_entry_id', row.timesheet_entry_id);
      })).orderBy('created_at').orderBy('correction_id');
   const values = proposed(row, corrections);
   const basis = row.ai_payload?.judge_basis;
   const job = await db('customer_jobs').where({ ...account, customer_job_id: values.customer_job_id }).first('job_type_id');
   const [type, work, history] = await Promise.all([
      db('customer_job_types').where({ ...account, job_type_id: basis?.job_type_id ?? job?.job_type_id ?? null }).first('job_description'),
      db('customer_general_work_descriptions').where({ ...account, general_work_description_id: values.general_work_description_id })
         .first('general_work_description'),
      judgeHistory(db, row.account_id, values.customer_id, values.general_work_description_id, row.transaction_id)
   ]);
   const rules = basis?.rules ?? (await resolveRuleBillability(db, {
      accountId: row.account_id, entityId: row.billing_entity_id, workDescriptionId: values.general_work_description_id,
      customerJobId: values.customer_job_id })).reasons.map(r => r.kind);
   const input = { notes: row.notes, minutes: Number(row.duration), category: row.category, business: row.business || row.entity,
      work_type: work?.general_work_description, job_type: type?.job_description, billable: values.is_transaction_billable,
      auto_created: basis?.auto_created ?? null, rules, sources: basis?.sources || {
         customer: row.ai_payload?.customer?.tier || 'unknown', work_type: 'ai', job: 'unknown', billable: 'unknown'
      }, ...history };
   return { row, values, input };
}

function score(groups, group, field, flag, wrong) {
   const key = JSON.stringify([group, field]);
   const counts = groups.get(key) || { group, field, tp: 0, fp: 0, tn: 0, fn: 0, unsure: 0 };
   if (flag === 'unsure') counts.unsure++;
   counts[flag === 'wrong' ? (wrong ? 'tp' : 'fp') : (wrong ? 'fn' : 'tn')]++;
   groups.set(key, counts);
}

async function main() {
   const { values: { live, limit } } = require('node:util').parseArgs({ options: {
      live: { type: 'boolean', default: false }, limit: { type: 'string', default: '100' }
   } });
   const { DS2_ENV_FILE: envFile, DATABASE_NAME: database } = process.env;
   if (!envFile?.trim() || !database?.trim() || database.trim().toLowerCase() === 'ds2_prod')
      throw new Error('Specify DS2_ENV_FILE and a non-production DATABASE_NAME.');
   if (!Number.isSafeInteger(+limit) || +limit < 1) throw new Error('Expected a positive integer --limit.');
   const config = require('dotenv').config({ path: envFile });
   if (config.error) throw new Error('Cannot load the specified environment file.');
   const db = makeDb({ envFile, database });
   try {
      if (!['localhost', '127.0.0.1', '::1'].includes(db.client.config.connection.host))
         throw new Error('Replay requires a local database copy.');
      const judge = require('../../src/ai_integrations/judge');
      const { estimateCost } = require('../../src/ai_integrations/bedrock/cost');
      const { _knownNamesFromCatalogs, PII_COLUMNS } = require('../../src/utils/piiRedactor');
      const { _stringFallbackRedact } = require('../../src/utils/comprehend');
      const { models } = judge.settings({ ...process.env, TIME_TRACKER_JUDGE: 'shadow' });
      const items = [];
      for (const row of await sample(db, +limit)) items.push(await replayInput(db, row));
      const inputTokens = items.reduce((n, x) => n + Math.ceil((judge.system.length + JSON.stringify(x.input).length) / 4), 0);
      const outputTokens = items.length * 1500;
      const cost = models.length ? estimateCost(models[0], inputTokens, outputTokens) : null;
      console.log({ rows: items.length, live, estimatedInputTokens: inputTokens, outputTokenBudget: outputTokens,
         estimatedUsdBeforeRetries: cost ?? 'unknown' });
      const groups = new Map(), accounts = new Map();
      for (const { row, values, input } of items) {
         const account = { account_id: row.account_id };
         if (!accounts.has(row.account_id)) accounts.set(row.account_id, _knownNamesFromCatalogs(
            await db('customers').where(account).select('display_name', 'customer_name', 'business_name'),
            await db('users').where(account).select('display_name')));
         const knownNames = accounts.get(row.account_id).concat(PII_COLUMNS.map(k => row[k]).filter(Boolean));
         const result = await judge.review({ input, models, knownNames,
            context: { accountId: row.account_id, timesheetEntryId: row.timesheet_entry_id },
            ...(live ? {} : { bedrockInvoker: async () => ({ json: judge.unsure('Dry run'), cost: 0 }),
               redact: async text => ({ redacted: _stringFallbackRedact(text, knownNames) }) }) });
         const business = row.account_id + '/' + (row.billing_entity_id ?? row.entity ?? 'unknown');
         for (const [field, col] of Object.entries(columns)) {
            const wrong = values[col] !== row[col];
            score(groups, 'all', field, result.fields[field], wrong);
            score(groups, business, field, result.fields[field], wrong);
         }
      }
      console.table([...groups.values()].map(c => ({ ...c,
         precision: c.tp + c.fp ? c.tp / (c.tp + c.fp) : null,
         recall: c.tp + c.fn ? c.tp / (c.tp + c.fn) : null })));
   } finally { await db.destroy(); }
}

module.exports = { proposed, score };
if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });
