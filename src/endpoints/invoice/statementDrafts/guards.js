'use strict';
const { ruleError } = require('../../payments/ledger-helpers');

async function assertNoOpen(db, accountId, entityId, ids, exceptDraft) {
   if (!ids.length) return;
   const query = db('statement_drafts').select('customer_id').where({ account_id: accountId })
      .whereIn('customer_id', ids).whereIn('status', ['prepared', 'approved']);
   if (entityId != null) query.where('billing_entity_id', entityId);
   if (exceptDraft != null) query.whereNot('draft_id', exceptDraft);
   const open = await query;
   if (open.length) throw Object.assign(ruleError('This client has a statement waiting for approval. Send or discard it first.', 409),
      { customerIds: open.map(row => row.customer_id) });
}
module.exports = { assertNoOpen };
