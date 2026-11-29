const NOTIFICATION_TYPES = Object.freeze({
   TRACKER_UPLOAD_PROCESSED: 'tracker_upload_processed',
   ROWS_HELD_FOR_REVIEW: 'rows_held_for_review',
   NEW_CUSTOMER_NEEDS_ADDITION: 'new_customer_needs_addition',
   AI_PROCESSING_FAILED: 'ai_processing_failed'
});

const processedLifetimeMs = 14 * 24 * 60 * 60 * 1000;
const defaultExpiry = (type, now) => type === NOTIFICATION_TYPES.TRACKER_UPLOAD_PROCESSED
   ? new Date(now.getTime() + processedLifetimeMs)
   : null;

const insertNotification = async (db, { accountId, userId, type, title, body = null, payload = {}, expiresAt = null }) => {
   if (!accountId || !userId || !type || !title) {
      throw new Error('accountId, userId, type, and title are required');
   }
   const [row] = await db('notifications')
      .insert({
         account_id: accountId,
         user_id: userId,
         type,
         title,
         body,
         payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
         expires_at: expiresAt ?? defaultExpiry(type, new Date())
      })
      .returning('*');
   return row;
};

const insertForUsers = async (db, { accountId, userIds, type, title, body = null, payload = {}, expiresAt = null }) => {
   if (!Array.isArray(userIds) || !userIds.length) return [];
   const now = new Date();
   const expiry = expiresAt ?? defaultExpiry(type, now);
   const rows = userIds.map(uid => ({
      account_id: accountId,
      user_id: uid,
      type,
      title,
      body,
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      expires_at: expiry,
      created_at: now
   }));
   return db('notifications').insert(rows).returning('*');
};

// Legacy payloads have only totals. An entry created after the notice cannot
// belong to it, but an undated entry could. NULL processed/deleted flags count
// as false. A re-held entry gets no new notice here and keeps its old one: a
// notice already marked read stays read, and a still-unread one counts the
// entry as held again.
const markResolvedHoldsRead = (db, accountId, userId) => db.raw(`
   UPDATE notifications AS n SET read_at = CURRENT_TIMESTAMP
   WHERE n.account_id = ? AND n.user_id = ? AND n.type = ? AND n.read_at IS NULL
     AND NOT EXISTS (
        SELECT 1 FROM timesheet_entries AS e
        WHERE e.account_id = n.account_id
          AND NOT COALESCE(e.is_processed, false) AND NOT COALESCE(e.is_deleted, false)
          AND e.hold_reason IS NOT NULL
          AND CASE WHEN n.payload->'heldEntryIds' IS NULL
                   THEN e.created_at <= n.created_at OR e.created_at IS NULL
                   ELSE n.payload->'heldEntryIds' @> jsonb_build_array(e.timesheet_entry_id)
              END
     )`, [accountId, userId, NOTIFICATION_TYPES.ROWS_HELD_FOR_REVIEW]);

// Best effort: the bell must still load if the update fails or is blocked.
// SET LOCAL comes first so the timeout covers every later lock wait in this
// transaction, including the audit hook's account lock.
const reconcileResolvedHolds = async (db, accountId, userId) => {
   try {
      await db.transaction(async trx => {
         await trx.raw("SET LOCAL lock_timeout = '500ms'");
         await markResolvedHoldsRead(trx, accountId, userId);
      });
   } catch (e) {
      console.error('[notifications] held-notice reconcile failed:', e.message);
   }
};

const listForUser = async (db, accountId, userId, { unreadOnly = false, limit = 30 } = {}) => {
   await reconcileResolvedHolds(db, accountId, userId);
   let query = db('notifications')
      .where({ account_id: accountId, user_id: userId })
      .orderBy('created_at', 'desc')
      .limit(Math.min(Number(limit) || 30, 200));
   if (unreadOnly) query = query.whereNull('read_at');
   query = query.where(qb => qb.whereNull('expires_at').orWhere('expires_at', '>', new Date()));
   return query;
};

const unreadCount = async (db, accountId, userId) => {
   await reconcileResolvedHolds(db, accountId, userId);
   const [{ count }] = await db('notifications')
      .where({ account_id: accountId, user_id: userId })
      .whereNull('read_at')
      .where(qb => qb.whereNull('expires_at').orWhere('expires_at', '>', new Date()))
      .count({ count: '*' });
   return Number(count || 0);
};

const markRead = async (db, accountId, userId, notificationId) => {
   const updated = await db('notifications')
      .where({ account_id: accountId, user_id: userId, notification_id: notificationId })
      .update({ read_at: new Date() })
      .returning('*');
   return updated && updated[0];
};

const markAllRead = async (db, accountId, userId) => {
   await db('notifications')
      .where({ account_id: accountId, user_id: userId })
      .whereNull('read_at')
      .update({ read_at: new Date() });
};

module.exports = {
   NOTIFICATION_TYPES,
   insertNotification,
   insertForUsers,
   listForUser,
   unreadCount,
   markRead,
   markAllRead
};
