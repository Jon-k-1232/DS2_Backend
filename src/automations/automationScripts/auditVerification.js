'use strict';
// Nightly full audit chain verification (migration 064). The Audit record view checks only what
// is new since the last checkpoint; this job re-hashes every account's whole chain, so an edit
// to an old event is caught within a day even if nobody prints or presses Verify. A valid run
// records a 'full' checkpoint. A failed run logs an error and raises an in-app notification
// for the account's admins (the same notifications the nightly integrity check uses).
const { scheduledAutomationsEnabled } = require('../../utils/environmentSwitches');
const service = require('../../endpoints/auditRecord/audit-record-service');

const ALERT_TYPE = 'audit_integrity_failed';

// Every API process with the switch on runs this job (there is no distributed scheduler lock),
// and a failure persists night after night. One unread alert per failure is enough: a new one
// is raised only once admins have read the last alert for the same failed event.
async function notifyAdmins(db, accountId, result) {
   const failed = result.failed_event_id == null ? null : String(result.failed_event_id);
   const open = await db('notifications').where({ account_id: accountId, type: ALERT_TYPE }).whereNull('read_at')
      .whereRaw("(payload->>'failed_event_id') IS NOT DISTINCT FROM ?::text", [failed]).first();
   if (open) return [];
   const notifications = require('../../endpoints/notifications/notifications-service');
   const admins = await db('users').where({ account_id: accountId }).whereRaw("LOWER(access_level) IN ('admin','super admin')").select('user_id');
   return notifications.insertForUsers(db, { accountId, userIds: admins.map(a => a.user_id), type: ALERT_TYPE,
      title: 'Audit chain verification failed',
      body: failed
         ? `The nightly full check of the audit record failed at event ${failed}. New audit record prints are refused until this is investigated.`
         : 'The nightly full check of the audit record found a chain head mismatch. New audit record prints are refused until this is investigated.',
      payload: { failed_event_id: failed, reason: result.reason || null, checked_events: result.checked_events ?? null } });
}

async function runNightlyVerification(db, { enabled = scheduledAutomationsEnabled, verify = service.checkpoint, notify = notifyAdmins } = {}) {
   if (!enabled()) return [];
   // Accounts with a chain head or any event: an account whose head row is missing still has its
   // events checked (and fails, as ds2_verify_audit requires a head for a non-empty chain).
   const accounts = (await db.raw('SELECT account_id FROM audit_chain_heads UNION SELECT account_id FROM audit_events ORDER BY account_id')).rows
      .map(r => Number(r.account_id));
   const results = [];
   for (const accountId of accounts) {
      try {
         const result = await verify(db, accountId, 'full');
         if (result && result.valid) { results.push({ accountId, valid: true, checkedEvents: Number(result.checked_events) }); continue; }
         console.error(`[audit] nightly full verification FAILED for account ${accountId}: ${result?.failed_event_id != null ? `event ${result.failed_event_id}` : 'chain head mismatch'} after ${result?.checked_events} valid event(s).`);
         try { await notify(db, accountId, result || {}); }
         catch (error) { console.error(`[audit] could not alert the admins of account ${accountId}:`, error.message); }
         results.push({ accountId, valid: false, failedEventId: result?.failed_event_id ?? null });
      } catch (error) {
         console.error(`[audit] nightly full verification could not run for account ${accountId}:`, error.message);
         results.push({ accountId, error: error.message });
      }
   }
   return results;
}

module.exports = { runNightlyVerification, notifyAdmins, ALERT_TYPE };
