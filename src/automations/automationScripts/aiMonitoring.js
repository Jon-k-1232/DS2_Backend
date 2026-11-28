'use strict';

const metrics = require('../../utils/metrics');
const { trackerFacts, changedCohorts } = require('../../endpoints/aiIntegration/ai-monitoring-queries');
const { isoDay, shiftDay } = require('../../endpoints/aiIntegration/ai-monitoring-service');

// A fixed seven-calendar-day window cannot be expressed by AVG over the
// variable extra datapoints CloudWatch fetches when evaluating an alarm.
async function publishDaily(db, now = new Date()) {
   if (!metrics.enabled() || !db) return;
   const to = shiftDay(isoDay(now), -1);
   const { rows } = await db.raw(`WITH ${changedCohorts}, ${trackerFacts({ fleet: true })},
      daily AS (SELECT day, count(*) AS processed, count(*) FILTER (WHERE posted) AS posted
         FROM tracker GROUP BY day),
      edits AS (SELECT day, count(DISTINCT (account_id, id)) AS corrected, max(created_at) AS last_edit
         FROM corrections GROUP BY day)
      SELECT d.day::text, posted, processed, coalesce(corrected, 0) AS corrected,
         coalesce(last_edit >= CAST(:to AS date), false) AS changed
      FROM daily d LEFT JOIN edits USING (day) ORDER BY d.day`, { from: shiftDay(to, -7), to });

   const baseline = rows.filter(r => r.day >= shiftDay(to, -7) && r.day < to);
   const current = rows.find(r => r.day === to);
   if (current && baseline.length) {
      const mean = baseline.reduce((sum, r) => sum + r.posted / r.processed, 0) / baseline.length;
      metrics.emit('ai.previousWeekAutoPostPct', 100 * mean, {}, 'Percent', { cohortDay: to });
      metrics.emit('ai.dailyAutoPostPct', 100 * current.posted / current.processed, {}, 'Percent', { cohortDay: to });
   }
   // Re-evaluate older posting cohorts when a reviewer supplies late feedback.
   // Maximum across these gauges alarms if any evaluated day exceeds threshold.
   for (const r of rows) {
      if ((r.day === to || r.changed) && Number(r.posted) > 0) {
         metrics.emit('ai.dailyCorrectionPct', 100 * r.corrected / r.posted, {}, 'Percent', { cohortDay: r.day });
      }
   }
}

module.exports = { publishDaily };
