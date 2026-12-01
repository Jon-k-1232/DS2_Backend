'use strict';
// The clean-room seed (test/fixtures/clean-room-seed.sql) holds one monthly
// recurring plan (id 1, customer B, bill_on_date 1, start 2026-01-01). The reset
// then runs migration 043, whose cutover makes the plan's first automated period
// the first period whose due date is on or after the reset day. With bill_on_date
// 1 that is the CURRENT month when the run day is the 1st, so that period is due
// "today": finalize answers 409 RECURRING_REVIEW_REQUIRED and a bulk prepare
// generates one extra occurrence. On every other day the first automated period
// is next month and nothing is due.
//
// These specs are about statements and unchanged balances, not recurring fees, so
// they move the seeded plan's first automated period to the first day of NEXT
// month (billing calendar). A period starting next month has a due date after
// "today" on every day of the year, so the seeded plan is never due during the run.

const SEED_PLAN_ID = 1;

// 'YYYY-MM-DD' -> first day of the following month, by calendar arithmetic only.
const nextMonthStart = ymd => {
   const month = Number(ymd.slice(0, 4)) * 12 + Number(ymd.slice(5, 7)); // 0-based index of next month
   return `${String(Math.floor(month / 12)).padStart(4, '0')}-${String((month % 12) + 1).padStart(2, '0')}-01`;
};

// `db` is the fixture's owner knex handle, `today` the billing-calendar day (YYYY-MM-DD)
// the app will use. Call after the seed + cutover and before the spec creates its own plans.
async function deferSeedPlan(db, today) {
   const firstAutomatedPeriod = nextMonthStart(today);
   const rows = await db('public.recurring_customers').where({ recurring_customer_id: SEED_PLAN_ID }).update({ first_automated_period: firstAutomatedPeriod }).returning(['recurring_customer_id', 'first_automated_period']);
   if (rows.length !== 1) throw new Error(`seeded recurring plan ${SEED_PLAN_ID} not found; cannot make the spec independent of the run date`);
   return firstAutomatedPeriod;
}

module.exports = { SEED_PLAN_ID, nextMonthStart, deferSeedPlan };
