const schedule = require('node-schedule');
const timeTrackerReminders = require('../src/automations/automationScripts/timeTrackerReminders');
const { scheduledAutomations } = require('../src/automations/automationOrchestrator');

describe('Automation orchestrator', () => {
   let originalScheduleJob;
   let originalThursday;
   let originalFriday;
   let originalMissing;
   let scheduledCalls;
   let invocationCounts;
   let originalEnabled;

   beforeEach(() => {
      originalEnabled = process.env.RUN_SCHEDULED_AUTOMATIONS;
      process.env.RUN_SCHEDULED_AUTOMATIONS = 'true';
      scheduledCalls = [];
      invocationCounts = {
         thursday: 0,
         friday: 0,
         missing: 0
      };

      originalScheduleJob = schedule.scheduleJob;
      originalThursday = timeTrackerReminders.sendThursdayReminderEmails;
      originalFriday = timeTrackerReminders.sendFridayReminderEmails;
      originalMissing = timeTrackerReminders.sendMissingTrackerReminderEmails;

      schedule.scheduleJob = (rule, callback) => {
         scheduledCalls.push({ rule, callback });
         return { cancel: () => {} };
      };

      timeTrackerReminders.sendThursdayReminderEmails = async () => {
         invocationCounts.thursday += 1;
      };
      timeTrackerReminders.sendFridayReminderEmails = async () => {
         invocationCounts.friday += 1;
      };
      timeTrackerReminders.sendMissingTrackerReminderEmails = async () => {
         invocationCounts.missing += 1;
      };
   });

   afterEach(() => {
      if (originalEnabled === undefined) delete process.env.RUN_SCHEDULED_AUTOMATIONS;
      else process.env.RUN_SCHEDULED_AUTOMATIONS = originalEnabled;
      schedule.scheduleJob = originalScheduleJob;
      timeTrackerReminders.sendThursdayReminderEmails = originalThursday;
      timeTrackerReminders.sendFridayReminderEmails = originalFriday;
      timeTrackerReminders.sendMissingTrackerReminderEmails = originalMissing;
   });

   it('schedules the three time-tracker automations and the nightly audit verification with the expected cron rules', async () => {
      scheduledAutomations();

      // Phase 1 cutover: AI training uploader cron was removed (its OpenAI
      // Vector Store target no longer exists). The three reminder jobs remain,
      // plus the nightly full audit chain verification (migration 064).
      expect(scheduledCalls).to.have.length(4);

      const [thursdayJob, fridayJob, missingJob, auditJob] = scheduledCalls;

      expect(thursdayJob.rule).to.deep.equal({ rule: '0 9 * * 4', tz: 'America/Phoenix' });
      expect(fridayJob.rule).to.deep.equal({ rule: '0 30 15 * * 5', tz: 'America/Phoenix' });
      expect(missingJob.rule).to.deep.equal({ rule: '0 9 * * *', tz: 'America/Phoenix' });
      expect(auditJob.rule).to.deep.equal({ rule: '30 2 * * *', tz: 'America/Phoenix' });

      await thursdayJob.callback();
      await fridayJob.callback();
      await missingJob.callback();
      await auditJob.callback(); // no database handle: does nothing

      expect(invocationCounts).to.deep.equal({
         thursday: 1,
         friday: 1,
         missing: 1
      });
   });

   it('runs the nightly audit verification with the application database and survives its failure', async () => {
      const auditVerification = require('../src/automations/automationScripts/auditVerification');
      const original = auditVerification.runNightlyVerification;
      const db = { name: 'app-db' }, seen = [];
      const errors = [], originalError = console.error;
      try {
         auditVerification.runNightlyVerification = async handle => { seen.push(handle); if (seen.length === 2) throw new Error('boom'); return []; };
         console.error = (...args) => errors.push(args.join(' '));
         scheduledAutomations(() => db);
         const auditJob = scheduledCalls.find(c => c.rule.rule === '30 2 * * *');
         await auditJob.callback();
         await auditJob.callback();
      } finally {
         auditVerification.runNightlyVerification = original;
         console.error = originalError;
      }
      expect(seen).to.deep.equal([db, db]);
      expect(errors.some(e => e.includes('[audit] nightly verification failed: boom'))).to.equal(true);
   });

   it('registers nothing, including the nightly audit verification, when scheduled automations are off', () => {
      process.env.RUN_SCHEDULED_AUTOMATIONS = 'false';
      scheduledAutomations(() => ({}));
      expect(scheduledCalls).to.have.length(0);
   });
});
