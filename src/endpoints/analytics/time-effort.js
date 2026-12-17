'use strict';
/**
 * Time Allocation "effort": where tracked time goes and what it costs,
 * whether or not it is ever billed.
 *
 * Input is the already filtered work of one prepared reporting snapshot (see
 * reporting-model.prepare): posted Time entries, flat Charges that carry their
 * tracker source's time, and unposted tracker rows. Cost is actual time
 * at the rate captured with the work, labelled the same way as Client Rates
 * (recorded / estimated / unknown).
 *
 * Posted rows use the recorded billable flag. Unposted tracker hours have their own bucket.
 *
 * Reconciliation: every breakdown partitions the same rows. Money is added in
 * integer cents. Total duration is rounded to hundredths of an hour once, from
 * integer minute units; that total is apportioned among the billable,
 * non-billable and unposted buckets, and each bucket among a breakdown's rows.
 * So each breakdown adds up exactly to the summary. Shares and rankings use the
 * unrounded durations.
 */
const { round, sum, laborCents } = require('./reporting-model');

const TOP_LIMIT = 10;
const HOUR_BUCKETS = ['billable', 'nonbillable', 'unposted'];
// Durations are summed as ten-thousandths of a minute (the stored precision), so
// equal durations compare as equal.
const UNITS_PER_MINUTE = 10000;
const UNITS_PER_HUNDREDTH_HOUR = (60 * UNITS_PER_MINUTE) / 100;

const DEFINITIONS = Object.freeze({
   scope: 'All tracked time by service date through As of: posted Time entries (billable and non-billable), tracker time posted as a flat Charge, and unposted tracker work. Each tracker source counts once, including processed rows without a posted entry. Charges without a tracker source carry no hours.',
   hours: 'Hours = billable + non-billable + unposted. Posted work keeps its recorded billable decision. Unposted hours have no billable decision yet. Total hours are rounded once and apportioned to hundredths so each breakdown adds up to the summary; shares and rankings use unrounded durations.',
   labor_cost: 'Actual hours at the cost rate captured with the work, rounded to cents per entry, half away from zero. Cost basis is recorded (captured snapshot), estimated (historical rate or quantity-only hours) or unknown. Any unknown cost leaves labor cost empty; known labor cost still totals the rest.',
   unposted: 'Unposted tracker work is grouped by its tracker category and suggested client. Rows without a suggested client are unassigned. Rows without a stored employee identity keep the recorded name and no staff ID.'
});

const toEffortRow = (row, bucket, staffId, workType, customerId) => ({
   bucket,
   userId: staffId ?? null,
   staff: row.staffName,
   staffActive: row.staffActive,
   workType,
   customerId: customerId ?? null,
   date: row.date,
   units: Math.round(row.minutes * UNITS_PER_MINUTE),
   standard: row.standard,
   // Effort rounds exact cents. The other reports keep their own labor figure.
   labor: laborCents(row.minutes, row.cost_rate_snapshot),
   costStatus: row.cost_status
});

const postedRow = w =>
   toEffortRow(
      { ...w, staffName: w.employee, staffActive: w.staff_active },
      w.is_transaction_billable ? 'billable' : 'nonbillable',
      w.logged_for_user_id,
      w.work_description,
      w.customer_id
   );

const unpostedRow = t =>
   toEffortRow(
      { ...t, staffName: t.staff, staffActive: t.staff_active },
      'unposted',
      t.staff_user_id,
      `Unposted tracker work: ${String(t.category || '').trim() || '(uncategorized)'}`,
      t.suggested_customer_id
   );

const groupBy = (rows, keyOf) => {
   const groups = new Map();
   for (const row of rows) {
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
   }
   return [...groups.values()];
};

// Largest-remainder rounding: integers close to each `amount / step` that add up
// to `target`. Equal remainders favor the earlier item.
const apportion = (amounts, target, step = 1) => {
   const result = amounts.map(amount => Math.floor(amount / step));
   let left = target - sum(result, n => n);
   const order = amounts.map((amount, index) => ({ index, remainder: amount - result[index] * step })).sort((a, b) => b.remainder - a.remainder || a.index - b.index);
   for (let i = 0; left > 0 && order.length; i++, left--) result[order[i % order.length].index]++;
   return result;
};

const unitsOf = rows => sum(rows, r => r.units);
const inBucket = (rows, bucket) => rows.filter(r => r.bucket === bucket);

// Report-wide hour totals in integer hundredths: the total duration is rounded
// once, then apportioned among the billability buckets.
const hourTargets = rows => {
   const shares = apportion(
      HOUR_BUCKETS.map(bucket => unitsOf(inBucket(rows, bucket))),
      Math.round(unitsOf(rows) / UNITS_PER_HUNDREDTH_HOUR),
      UNITS_PER_HUNDREDTH_HOUR
   );
   return Object.fromEntries(HOUR_BUCKETS.map((bucket, i) => [bucket, shares[i]]));
};

const measures = (rows, hundredths, totalUnits) => {
   const hours = sum(HOUR_BUCKETS, b => hundredths[b]);
   const unknown = rows.filter(r => r.costStatus === 'unknown');
   const estimated = rows.filter(r => r.costStatus === 'estimated');
   const known = sum(rows, r => r.labor) / 100;
   return {
      hours: hours / 100,
      billable_hours: hundredths.billable / 100,
      nonbillable_hours: hundredths.nonbillable / 100,
      unposted_hours: hundredths.unposted / 100,
      share_of_hours_pct: totalUnits > 0 ? round((unitsOf(rows) / totalUnits) * 100) : null,
      labor_cost: unknown.length ? null : known,
      known_labor_cost: known,
      cost_status: unknown.length ? 'unknown' : estimated.length ? 'estimated' : 'recorded',
      estimated_cost_count: estimated.length,
      estimated_labor_cost: sum(estimated, r => r.labor) / 100,
      unknown_cost_count: unknown.length,
      unknown_cost_standard_value: sum(unknown, r => r.standard) / 100,
      standard_work_value: sum(rows, r => r.standard) / 100,
      entries: rows.length
   };
};

// Longest first; ties by name, then by id with a missing id last.
const byDuration = (nameField, idField) => {
   const idOf = group => group.identity[idField] ?? Number.MAX_SAFE_INTEGER;
   return (a, b) => b.units - a.units || String(a.identity[nameField]).localeCompare(String(b.identity[nameField])) || (idField ? idOf(a) - idOf(b) : 0);
};
const chronologically = (a, b) => a.identity.year - b.identity.year || a.identity.month - b.identity.month;

const breakdown = (rows, targets, keyOf, identify, compare) => {
   // Sort before apportioning: equal remainders favor the higher-ranked row.
   const groups = groupBy(rows, keyOf)
      .map(members => ({ members, identity: identify(members[0]), units: unitsOf(members) }))
      .sort(compare);
   const shares = {};
   for (const bucket of HOUR_BUCKETS) {
      shares[bucket] = apportion(
         groups.map(group => unitsOf(inBucket(group.members, bucket))),
         targets[bucket],
         UNITS_PER_HUNDREDTH_HOUR
      );
   }
   const totalUnits = unitsOf(rows);
   return groups.map((group, i) => ({
      ...group.identity,
      ...measures(group.members, Object.fromEntries(HOUR_BUCKETS.map(b => [b, shares[b][i]])), totalUnits)
   }));
};

const clientBreakdown = (rows, targets, customerName) => breakdown(
   rows,
   targets,
   r => r.customerId,
   r => ({ customer_id: r.customerId, customer: r.customerId == null ? 'Unassigned tracker work' : customerName(r.customerId) }),
   byDuration('customer', 'customer_id')
);

const clientEffort = ({ posted = [], unposted = [], customerName }) => {
   const rows = [...posted.map(postedRow), ...unposted.map(unpostedRow)];
   return clientBreakdown(rows, hourTargets(rows), customerName);
};

const buildEffort = ({ posted, unposted, customerName }) => {
   const rows = [...posted.map(postedRow), ...unposted.map(unpostedRow)];
   const targets = hourTargets(rows);

   const byWorkType = breakdown(rows, targets, r => r.workType, r => ({ work_type: r.workType }), byDuration('work_type'));
   const byStaff = breakdown(
      rows,
      targets,
      // Unmatched tracker names have no user id; keep each name separate.
      r => (r.userId == null ? `name:${r.staff}` : `id:${r.userId}`),
      r => ({ user_id: r.userId, staff: r.staff, is_active: r.staffActive }),
      byDuration('staff', 'user_id')
   );
   const byClient = clientBreakdown(rows, targets, customerName);
   const byMonth = breakdown(rows, targets, r => r.date.slice(0, 7), r => ({ year: Number(r.date.slice(0, 4)), month: Number(r.date.slice(5, 7)) }), chronologically);

   return {
      definitions: DEFINITIONS,
      summary: measures(rows, targets, unitsOf(rows)),
      byWorkType,
      byStaff,
      byClient,
      byMonth,
      topClientsByHours: byClient.filter(r => r.customer_id != null).slice(0, TOP_LIMIT),
      // Ranked on known cost; a row's cost_status says when that is incomplete.
      // The stable sort keeps the duration order for equal cost.
      topWorkTypesByCost: [...byWorkType].sort((a, b) => b.known_labor_cost - a.known_labor_cost).slice(0, TOP_LIMIT)
   };
};

module.exports = { buildEffort, clientEffort, apportion, DEFINITIONS, TOP_LIMIT };
