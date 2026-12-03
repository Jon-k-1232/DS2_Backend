'use strict';
const { BILLING_INCREMENTS, DEFAULT_INCREMENT } = require('../../utils/timeAmounts');
const { id, text } = require('../../utils/ledgerAction');
const { ruleError } = require('../payments/ledger-helpers');
const audit = require('../../utils/auditContext');

const subjects = new Map([
   ['work_description', ['customer_general_work_descriptions', 'general_work_description_id', 'general_work_description', 'is_general_work_description_active']],
   ['job_type', ['customer_job_types', 'job_type_id', 'job_description', 'is_job_type_active']],
   ['job_category', ['customer_job_categories', 'customer_job_category_id', 'customer_job_category', 'is_job_category_active']]
]);
const entityColumns = ['billing_entity_id', 'name', 'bill_unlisted_work', 'default_job_type_id', 'billing_increment_minutes'];
const key = (kind, subjectId) => kind + ':' + subjectId;
const indexRules = rows => new Map(rows.map(r => [key(r.subject_kind, r.subject_id), r.is_billable]));
const inAccount = (db, table, accountId) => db(table).where({ account_id: accountId });

async function pricingEntity(db, accountId, entityId) {
   const entity = await inAccount(db, 'billing_entities', Number(accountId))
      .where(entityId == null ? { is_default: true } : { billing_entity_id: Number(entityId) }).first();
   if (!entity && entityId != null) throw ruleError('Billing entity not found.', 404);
   return entity;
}

async function businessIncrement(db, accountId, entityId) {
   const entity = await pricingEntity(db, accountId, entityId);
   return entity?.billing_increment_minutes ?? DEFAULT_INCREMENT;
}

async function resolveRuleBillability(db, { accountId, entityId, workDescriptionId, customerJobId }) {
   const entity = await pricingEntity(db, accountId, entityId);
   // Older accounts can have no default. No business-specific rules apply there.
   if (!entity && entityId != null) throw ruleError('Billing entity not found.', 404);
   const lookup = (table, column, value) => value == null ? null :
      inAccount(db, table, accountId).where({ [column]: value }).first();
   const entityRules = () => inAccount(db, 'billability_rules', accountId).where({ billing_entity_id: entity.billing_entity_id });
   const [job, hasBusinessRules] = await Promise.all([
      lookup('customer_jobs', 'customer_job_id', customerJobId),
      entity && (!entity.bill_unlisted_work || entityRules().where({ is_billable: false }).first('rule_id'))
   ]);
   if (!hasBusinessRules && job?.is_billable !== false) return { billable: true, reasons: [] };

   const type = await lookup('customer_job_types', 'job_type_id', job?.job_type_id);
   const reasons = [];
   if (job?.is_billable === false) {
      reasons.push({ kind: 'job', id: job.customer_job_id,
         label: `Job: ${type?.job_description ?? '#' + job.customer_job_id} is not billable` });
   }
   if (!hasBusinessRules) return { billable: false, reasons };

   const work = await lookup('customer_general_work_descriptions', 'general_work_description_id', workDescriptionId);
   const category = await lookup('customer_job_categories', 'customer_job_category_id', type?.customer_job_category_id);
   const rows = { work_description: work, job_type: type, job_category: category };
   const ids = [...subjects].flatMap(([kind, [, pk]]) => rows[kind] ? [rows[kind][pk]] : []);
   const rules = indexRules(await entityRules().whereIn('subject_id', ids));
   for (const [kind, [, pk, label]] of subjects) {
      const row = rows[kind];
      if (row && rules.get(key(kind, row[pk])) === false) reasons.push({ kind, id: row[pk], label: row[label] });
   }
   if (!entity.bill_unlisted_work && rules.get(key('work_description', work?.general_work_description_id)) == null) {
      reasons.push({ kind: 'unlisted_work', id: work?.general_work_description_id ?? null,
         label: work?.general_work_description || 'No listed work description' });
   }
   return { billable: reasons.length === 0, reasons };
}

async function list(db, accountId, selection, { includeIncrement = false } = {}) {
   const entities = await inAccount(db, 'billing_entities', accountId)
      .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'name' }])
      .select(...entityColumns, 'is_default');
   const selectedId = selection == null || selection === '' ? null : id(selection);
   const entity = entities.find(e => selectedId == null ? e.is_default : e.billing_entity_id === selectedId);
   if (!entity) throw ruleError('Billing entity not found.', 404);
   const { billing_entity_id, bill_unlisted_work } = entity;
   const rules = indexRules(await inAccount(db, 'billability_rules', accountId).where({ billing_entity_id }));
   const [workDescriptions, jobTypes, jobCategories] = await Promise.all([...subjects].map(async ([kind, [table, pk, label, active]]) => {
      const rows = await inAccount(db, table, accountId).orderBy(label).orderBy(pk);
      return rows.map(row => {
         const rule = rules.get(key(kind, row[pk])) ?? null;
         const item = { id: row[pk], label: row[label], active: row[active], rule };
         if (kind === 'work_description') return { ...item, effective: rule ?? bill_unlisted_work };
         // A line with only a job type/category also has no listed work description.
         const effective = bill_unlisted_work && rule !== false;
         if (kind === 'job_category') return { ...item, billingEntityId: row.billing_entity_id, effective };
         const categoryId = row.customer_job_category_id;
         return { ...item, categoryId, effective: effective && rules.get(key('job_category', categoryId)) !== false };
      });
   }));
   const labels = new Map(jobCategories.map(c => [c.id, c.label]));
   for (const type of jobTypes) type.categoryLabel = labels.get(type.categoryId) ?? null;
   const present = e => ({ billing_entity_id: e.billing_entity_id, name: e.name, bill_unlisted_work: e.bill_unlisted_work,
      default_job_type_id: e.default_job_type_id ?? null,
      ...(includeIncrement && { billing_increment_minutes: e.billing_increment_minutes }) });
   return { entity: present(entity), entities: entities.map(present), workDescriptions, jobTypes, jobCategories };
}

async function requireRow(trx, accountId, table, column, value) {
   const row = await inAccount(trx, table, accountId).where({ [column]: id(value) }).first();
   if (!row) throw ruleError('Record not found in this account.', 404);
   return row;
}
const requireEntity = (trx, accountId, value) => requireRow(trx, accountId, 'billing_entities', 'billing_entity_id', value);
function write(db, reason, fn) {
   const why = text(reason, 'Reason', 500);
   if (why.length < 3) throw ruleError('Reason must be at least 3 characters.', 400);
   return db.transaction(trx => audit.isolate(trx, async () => {
      await audit.setReason(trx, why);
      return fn(trx);
   }));
}

async function updateRule(db, accountId, actorId, body) {
   const spec = subjects.get(body.subjectKind);
   if (!spec || (body.isBillable !== null && typeof body.isBillable !== 'boolean')) {
      throw ruleError('Choose a valid subject and a boolean or null rule.', 400);
   }
   const identity = { account_id: accountId, billing_entity_id: id(body.entityId),
      subject_kind: body.subjectKind, subject_id: id(body.subjectId) };
   return write(db, body.reason, async trx => {
      await requireEntity(trx, accountId, identity.billing_entity_id);
      await requireRow(trx, accountId, spec[0], spec[1], identity.subject_id);
      if (body.isBillable === null) {
         await trx('billability_rules').where(identity).del();
         return { ...identity, is_billable: null };
      }
      const changes = { is_billable: body.isBillable, updated_by_user_id: actorId, updated_at: trx.fn.now() };
      const [row] = await trx('billability_rules').insert({ ...identity, ...changes, created_by_user_id: actorId })
         .onConflict(Object.keys(identity)).merge(changes).returning('*');
      return row;
   });
}

// Business settings include the time increment, billUnlistedWork and defaultJobTypeId (a job type
// id, or null to clear). The default job type is used for tracker work when the
// business has no job at all for the client (migration 055); the database refuses
// a type from another account or owned by another business.
async function updateEntity(db, accountId, actorId, body) {
   const changes = {};
   if ('billUnlistedWork' in body) {
      if (typeof body.billUnlistedWork !== 'boolean') throw ruleError('billUnlistedWork must be a boolean.', 400);
      changes.bill_unlisted_work = body.billUnlistedWork;
   }
   if ('defaultJobTypeId' in body) changes.default_job_type_id = body.defaultJobTypeId === null ? null : id(body.defaultJobTypeId);
   if ('billingIncrementMinutes' in body) {
      if (!BILLING_INCREMENTS.includes(body.billingIncrementMinutes)) {
         throw ruleError('billingIncrementMinutes must be one of ' + BILLING_INCREMENTS.join(', ') + '.', 400);
      }
      changes.billing_increment_minutes = body.billingIncrementMinutes;
   }
   if (!Object.keys(changes).length) throw ruleError('Nothing to change: send billUnlistedWork, defaultJobTypeId or billingIncrementMinutes.', 400);
   return write(db, body.reason, async trx => {
      const [row] = await inAccount(trx, 'billing_entities', accountId).where({ billing_entity_id: id(body.entityId) })
         .update({ ...changes, version: trx.raw('version + 1'), updated_at: trx.fn.now() })
         .returning(entityColumns);
      if (!row) throw ruleError('Billing entity not found.', 404);
      return row;
   });
}

async function updateCategory(db, accountId, actorId, body) {
   const categoryId = id(body.categoryId);
   const owner = body.billingEntityId === null ? null : id(body.billingEntityId);
   return write(db, body.reason, async trx => {
      if (owner !== null) await requireEntity(trx, accountId, owner);
      const [row] = await inAccount(trx, 'customer_job_categories', accountId).where({ customer_job_category_id: categoryId })
         .update({ billing_entity_id: owner }).returning(['customer_job_category_id', 'billing_entity_id']);
      if (!row) throw ruleError('Job category not found.', 404);
      return row;
   });
}

module.exports = { pricingEntity, businessIncrement, resolveRuleBillability, list, updateRule, updateEntity, updateCategory };
