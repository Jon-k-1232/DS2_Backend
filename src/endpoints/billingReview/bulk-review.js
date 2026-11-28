'use strict';
const { createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');
const { id, text } = require('../../utils/ledgerAction');
const audit = require('../../utils/auditContext');
const { ruleError } = require('../payments/ledger-helpers');
const held = require('./held-groups');
const service = require('./billingReview-service');

function validate(key, body) {
   if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key || '')) throw ruleError('Idempotency-Key must be a UUID.', 400);
   const { action, entryIds, payload, reason } = body;
   if (!Array.isArray(entryIds) || !entryIds.length || entryIds.length > 200 ||
       !entryIds.every(v => Number.isInteger(v) && v > 0 && v <= 2147483647) || new Set(entryIds).size !== entryIds.length) {
      throw ruleError('Choose 1 to 200 distinct time entries.', 400);
   }
   const fields = { create_job_and_post: ['jobTypeId'], post_not_billable: [],
      post_as_suggested: ['customer_id','customer_job_id','general_work_description_id','is_transaction_billable'] };
   if (typeof action !== 'string' || !Object.hasOwn(fields, action) || !payload || Array.isArray(payload) || typeof payload !== 'object' ||
       Object.keys(payload).some(k => !fields[action].includes(k)) ||
       Object.keys(body).some(k => !['action','entryIds','payload','reason','entityId'].includes(k))) {
      throw ruleError('Choose a supported bulk action and payload.', 400);
   }
   for (const field of fields[action]) {
      if (field === 'is_transaction_billable') {
         if (Object.hasOwn(payload, field) && typeof payload[field] !== 'boolean') throw ruleError('Invalid billable flag.', 400);
      } else if (id(payload[field]) !== payload[field]) throw ruleError('Expected a numeric record ID.', 400);
   }
   const why = text(reason, 'Reason', 500);
   if (why.length < 3) throw ruleError('Reason must be at least three characters.', 400);
   return why;
}
async function post(trx, accountId, actorId, entityId, entryId, body, reason) {
   const { rows: [plan] } = await held.query(trx, accountId, entityId, entryId);
   if (!plan || held.selectAction(plan) !== body.action || !isDeepStrictEqual(plan.payload, body.payload)) {
      throw ruleError('This entry no longer matches the selected action.', 409);
   }
   if (body.action === 'create_job_and_post') {
      return service.createJobAndPost(trx, accountId, entryId, plan.payload.jobTypeId, actorId, null, reason);
   }
   return service.reprocessHeldEntryWithOverrides(trx, accountId, entryId, {
      customer_id: plan.customer_id, customer_job_id: plan.customer_job_id,
      general_work_description_id: plan.general_work_description_id, logged_for_user_id: plan.matched_user_id,
      is_transaction_billable: body.action === 'post_not_billable' ? false : plan.payload.is_transaction_billable
   }, actorId, reason);
}
async function bulk(db, accountId, actorId, entityId, key, body) {
   const reason = validate(key, body);
   key = key.toLowerCase();
   // Payload order has no meaning. Entry order determines response order.
   const input = Object.keys(body).sort().map(k => [k, k === 'payload'
      ? Object.keys(body.payload).sort().map(field => [field, body.payload[field]]) : body[k]]);
   const hash = createHash('sha256').update(JSON.stringify([entityId, input])).digest('hex');
   const atomic = fn => db.transaction(trx => audit.isolate(trx, async () => {
      // Same lock order as the audit trigger and ledger writers.
      await trx.raw('SELECT pg_advisory_xact_lock(260026, ?::integer)', [accountId]);
      await audit.setReason(trx, reason);
      return fn(trx);
   }));
   const records = (trx, action) => trx('audit_actions').where({ account_id: accountId, action })
      .whereRaw("detail->>'key' = ?", [key]);
   const record = (trx, action, details) => trx('audit_actions').insert({
      account_id: accountId, action, detail: { key, ...details }
   }).returning('action_id');
   const { manifest, saved } = await atomic(async trx => {
      const prior = await records(trx, 'bulk_review_request').first();
      if (!prior) {
         const [request] = await record(trx, 'bulk_review_request', { hash });
         return { manifest: request.action_id, saved: [] };
      }
      if (prior.detail.hash !== hash) throw ruleError('This key was used for a different bulk request.', 409);
      const receipts = await records(trx, 'bulk_review_entry').where('action_id','>',prior.action_id);
      return { manifest: prior.action_id, saved: receipts.map(r => r.detail.result) };
   });
   const cached = new Map(saved.map(r => [r.entryId, r]));
   const results = [];
   for (const entryId of body.entryIds) {
      if (cached.has(entryId)) {
         results.push(cached.get(entryId));
         continue;
      }
      results.push(await atomic(async trx => {
         const prior = await records(trx, 'bulk_review_entry').where('action_id','>',manifest)
            .whereRaw("detail->>'entryId' = ?", [String(entryId)]).first();
         if (prior) return prior.detail.result;
         let result;
         try {
            const posted = await trx.transaction(sp => post(sp, accountId, actorId, entityId, entryId, body, reason));
            result = { entryId, ok: true, message: 'Posted.', transactionId: posted.transactionId };
         } catch (err) {
            const expected = err.isLedgerRule || ['ENTRY_ALREADY_APPLIED','NOT_FOUND','INVALID_FIELD','MISSING_FIELD'].includes(err.code);
            result = { entryId, ok: false, message: expected ? err.message : 'Could not post this entry.' };
         }
         // The receipt commits with a successful post, or after its savepoint rolled back.
         await record(trx, 'bulk_review_entry', { entryId, result });
         return result;
      }));
   }
   return results;
}
module.exports = bulk;
