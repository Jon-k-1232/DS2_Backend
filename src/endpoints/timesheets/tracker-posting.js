'use strict';

// Both mechanisms identify a posting. Use the physical ledger across business
// scopes and verify that legacy evidence still points to a live transaction.
async function findAppliedTransactionId(db, accountId, entryId) {
   const ledger = () => db('public.customer_transactions').where({ account_id: accountId });
   const direct = await ledger().where({ source_timesheet_entry_id: entryId }).first('transaction_id');
   if (direct) return direct.transaction_id;
   const links = await db('public.ai_category_training_examples')
      .where({ account_id: accountId, timesheet_entry_id: entryId })
      .whereNotNull('transaction_id').select('transaction_id');
   if (!links.length) return null;
   const live = await ledger().whereIn('transaction_id', links.map(row => row.transaction_id)).first('transaction_id');
   return live?.transaction_id ?? null;
}

// Rows uploaded before reviewer revisions were recorded start at revision zero.
function pendingEntry(db, accountId, entry) {
   return db('timesheet_entries')
      .where({ account_id: accountId, timesheet_entry_id: entry.timesheet_entry_id, is_processed: false, is_deleted: false })
      .whereRaw("coalesce(ai_payload->'review'->>'revision', '0') = ?", [String(entry.ai_payload?.review?.revision ?? 0)]);
}

module.exports = { findAppliedTransactionId, pendingEntry };
