const schedule = require('node-schedule');
const timeTrackerReminders = require('./automationScripts/timeTrackerReminders');
const { scheduledAutomationsEnabled } = require('../utils/environmentSwitches');

// Start automations. List all scheduled automations here.
// The legacy weekly AI-training upload (which sent sanitized examples to an
// OpenAI Vector Store) was removed in the Phase 1 cutover. The new pipeline
// closes the learning loop in-prompt via per-account few-shot examples
// pulled from ai_category_training_examples, so no scheduled upload is
// needed.
const scheduledAutomations = (getDb = () => null) => {
   // Guard direct callers as well as app startup. Off means no registered jobs.
   if (!scheduledAutomationsEnabled()) return;
   if (require('../utils/metrics').enabled()) {
      schedule.scheduleJob({ rule: '10 0 * * *', tz: 'Etc/UTC' }, async () => {
         try {
            await require('./automationScripts/aiMonitoring').publishDaily(getDb());
         } catch {
            console.error('[ai-monitoring] Daily cohort metrics query failed.');
         }
      });
   }
   // Thursday 9 AM AZ
   schedule.scheduleJob({ rule: '0 9 * * 4', tz: 'America/Phoenix' }, async () => {
      await timeTrackerReminders.sendThursdayReminderEmails();
   });
   // Friday 3:30 PM AZ
   schedule.scheduleJob({ rule: '0 30 15 * * 5', tz: 'America/Phoenix' }, async () => {
      await timeTrackerReminders.sendFridayReminderEmails();
   });
   // Daily 9 AM AZ
   schedule.scheduleJob({ rule: '0 9 * * *', tz: 'America/Phoenix' }, async () => {
      await timeTrackerReminders.sendMissingTrackerReminderEmails();
      const db = getDb();
      if (db) await require('./automationScripts/recurringBilling').prepareRecurring(db);
      // Domino guard: the daily whole-account integrity check (flags + one admin notification).
      // It shares this job so the registered schedule is unchanged; it never throws.
      if (db) {
         try { await require('../endpoints/accountAudit/integrity/integrity-checks').runNightly(db); }
         catch (error) { console.error('[integrity] daily check failed:', error.message); }
      }
   });
   // Nightly 2:30 AM AZ: full audit chain verification of every account (migration 064). The
   // Audit record view only checks what is new since its last checkpoint; this re-hashes all of it.
   schedule.scheduleJob({ rule: '30 2 * * *', tz: 'America/Phoenix' }, async () => {
      const db = getDb();
      if (!db) return;
      try { await require('./automationScripts/auditVerification').runNightlyVerification(db); }
      catch (error) { console.error('[audit] nightly verification failed:', error.message); }
   });
};

module.exports = { scheduledAutomations };
