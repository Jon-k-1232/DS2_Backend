'use strict';
// Set or clear one per-business Billable rule (billability_rules, migration 052)
// through the same service call as the Admin screen's PUT /billing-rules, so the
// audit ledger records the actor and reason.
const { parseOptions: parseCommon, targetTransaction, runCli } = require('./admin-cli');
const billingRules = require('../../src/endpoints/billingRules/billingRules-service');

const source = 'script/set-billability-rule';
// Subject kind → the list in billingRules.list() that holds its labelled rows.
const lists = { work_description: 'workDescriptions', job_type: 'jobTypes', job_category: 'jobCategories' };
const billableValues = { true: true, false: false, clear: null };

function parseOptions(args, env) {
   const options = parseCommon(args, env, { kind: { type: 'string' }, subject: { type: 'string' }, billable: { type: 'string' } });
   const { kind, subject, billable } = options;
   if (!Object.hasOwn(lists, kind ?? '')) throw new Error('--kind must be work_description, job_type or job_category.');
   if (!subject?.trim()) throw new Error('--subject is required (the exact label).');
   if (!Object.hasOwn(billableValues, billable ?? '')) throw new Error('--billable must be true, false or clear.');
   return { ...options, isBillable: billableValues[billable] };
}

// The Admin list already returns every labelled row of the account with its rule and
// effective value for this business; match the label exactly (case-sensitive).
async function findSubject(trx, accountId, entityId, kind, subject) {
   const view = await billingRules.list(trx, accountId, entityId);
   const matches = view[lists[kind]].filter(item => item.label === subject);
   if (matches.length !== 1) {
      throw new Error(`--subject must match exactly one ${kind} label in the selected account (found ${matches.length}).`);
   }
   return { view, item: matches[0] };
}

// Dry-run preview of the "effective" value billingRules.list() will report once the
// rule is written (same formula; the apply path re-reads it from the service instead).
function previewEffective(view, kind, item, rule) {
   const unlisted = view.entity.bill_unlisted_work;
   if (kind === 'work_description') return rule ?? unlisted;
   const categoryRule = kind === 'job_type' ? view.jobCategories.find(c => c.id === item.categoryId)?.rule : null;
   return unlisted && rule !== false && categoryRule !== false;
}

function run(db, options) {
   const { accountId, actorId, apply, reason, kind, subject, isBillable } = options;
   return targetTransaction(db, options, source, apply, async (trx, entity) => {
      const entityId = entity.billing_entity_id;
      const before = await findSubject(trx, accountId, entityId, kind, subject);
      const changed = before.item.rule !== isBillable;
      let after = before;
      if (changed && apply) {
         await billingRules.updateRule(trx, accountId, actorId,
            { entityId, subjectKind: kind, subjectId: before.item.id, isBillable, reason });
         after = await findSubject(trx, accountId, entityId, kind, subject);
      } else if (changed) {
         after = { item: { rule: isBillable, effective: previewEffective(before.view, kind, before.item, isBillable) } };
      }
      return { account_id: accountId, billing_entity_id: entityId, business: entity.name,
         bill_unlisted_work: before.view.entity.bill_unlisted_work, subject_kind: kind, subject_id: before.item.id,
         subject_label: before.item.label, subject_active: before.item.active, requested: isBillable,
         before: before.item.rule, after: after.item.rule,
         effective_before: before.item.effective, effective_after: after.item.effective,
         actor_user_id: actorId, reason, dry_run: !apply,
         counts: apply ? { rules_changed: Number(changed) } : { rules_to_change: Number(changed) } };
   });
}

if (require.main === module) runCli(parseOptions, run).catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { parseOptions, run };
