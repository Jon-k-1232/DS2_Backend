'use strict';
// Guard for the date-dependent clean-room / H10 integration specs. Those specs seed
// one monthly plan (bill_on_date 1, start 2026-01-01) and the reset applies the
// migration-043 cutover on the run day. Run on the 1st, that plan's current-month
// period is due "today". test/helpers/recurring-seed.js starts the plan next month;
// this spec proves, for every day of the calendar ranges below, that the fix holds and
// that the unfixed seed is date-dependent exactly on the 1st.
const c = require('../../../src/endpoints/recurringCustomer/recurring-calendar');
const { nextMonthStart } = require('../../helpers/recurring-seed');

const DAY_MS = 86400000;
const iso = ms => new Date(ms).toISOString().slice(0, 10);
function* days(from, to) {
   for (let ms = Date.parse(from); ms <= Date.parse(to); ms += DAY_MS) yield iso(ms);
}
// Every day of: 2024-2029 (leap 2024 and 2028, non-leap 2025-2027 and 2029), a stretch around the
// 2100 non-leap century year (divisible by 100, not by 400) and February-March of the 2400 leap century year.
const RANGES = [['2024-01-01', '2029-12-31'], ['2099-12-01', '2101-03-31'], ['2400-02-01', '2400-03-31']];
const eachDay = fn => RANGES.forEach(([from, to]) => { for (const day of days(from, to)) fn(day); });
// Independent oracle: last calendar day of the month containing `day`.
const lastOfMonth = day => iso(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0));

describe('Seeded recurring plan is independent of the run date', function () {
   this.timeout(30000);
   const seed = { subscription_frequency: 'Monthly', bill_on_date: 1, start_date: '2026-01-01', anchor_start_date: '2026-01-01' };

   it('nextMonthStart handles month ends, year end, February and leap years', () => {
      const cases = { '2026-01-01': '2026-02-01', '2026-01-31': '2026-02-01', '2026-02-28': '2026-03-01', '2027-02-28': '2027-03-01', '2028-02-28': '2028-03-01', '2028-02-29': '2028-03-01',
         '2100-02-28': '2100-03-01', '2400-02-29': '2400-03-01', '2026-04-30': '2026-05-01', '2026-12-01': '2027-01-01', '2026-12-31': '2027-01-01' };
      for (const [day, expected] of Object.entries(cases)) expect(nextMonthStart(day), day).to.equal(expected);
   });

   it('nextMonthStart is the day after the last day of the current month, for every day', () => {
      let count = 0;
      eachDay(day => {
         const next = nextMonthStart(day);
         expect(next, day).to.equal(iso(Date.parse(lastOfMonth(day)) + DAY_MS));
         expect(next.slice(8), day).to.equal('01');
         expect(next > day, day).to.equal(true);
         count++;
      });
      expect(count).to.be.greaterThan(2500);
   });

   it('the unfixed seed (043 cutover on the run day) is due today on the 1st and only then', () => {
      eachDay(day => {
         if (day < seed.start_date) return;
         const plan = { ...seed, first_automated_period: c.firstPeriod(seed, day) };
         const due = c.periods(plan, day);
         if (day.endsWith('-01')) expect(due.map(p => p.dueDate), day).to.deep.equal([day]);
         else expect(due, day).to.deep.equal([]);
      });
   });

   it('with the first automated period moved to next month, no period is due on any day, nor for the rest of that month', () => {
      eachDay(day => {
         if (day < seed.start_date) return;
         const plan = { ...seed, first_automated_period: nextMonthStart(day) };
         expect(c.periods(plan, day), day).to.deep.equal([]);
         expect(c.periods(plan, lastOfMonth(day)), `${day} through month end`).to.deep.equal([]);
         expect(c.periods(plan, nextMonthStart(day)).map(p => p.periodStart), `${day} becomes due only next month`).to.deep.equal([nextMonthStart(day)]);
      });
   });

   it("the H10 test's synthetic plans (start = end = today, billDay = today's day) are due exactly once on every day, so eight plans prepare eight fees", () => {
      eachDay(day => {
         const fields = { subscription_frequency: 'monthly', bill_on_date: Number(day.slice(8)), start_date: day, end_date: day, recurring_bill_amount: 10, is_recurring_customer_active: true };
         expect(() => c.validate(fields), day).to.not.throw();
         // Same stored shape as savePlan's insert: anchor = start, first period = first of the start month.
         const plan = { ...fields, anchor_start_date: day, first_automated_period: day.slice(0, 8) + '01' };
         const due = c.periods(plan, day);
         expect(due.map(p => p.dueDate), day).to.deep.equal([day]);
         const deferredSeed = { ...seed, first_automated_period: nextMonthStart(day) };
         const pending = [...Array(8).fill(plan), deferredSeed].reduce((n, p) => n + c.periods(p, day).length, 0);
         expect(pending, `${day}: eight synthetic plans + deferred seed plan`).to.equal(8);
      });
   });
});
