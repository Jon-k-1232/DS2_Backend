const dayjs = require('dayjs');
const timesheets = require('../../../src/endpoints/timesheets/timesheets-service');

const month = dayjs('2026-11-15');
const november = { start: month.startOf('month').toDate(), end: month.endOf('month').toDate() };

function trackerDb(start, end) {
   const tracker = { time_tracker_start_date: dayjs(start).toDate(), time_tracker_end_date: dayjs(end).toDate() };
   let rows = [tracker];
   const query = {
      andWhere(column, operator, value) {
         if (arguments.length === 3) {
            const field = column.split('.').pop();
            if (operator === '<=') rows = rows.filter(row => row[field] <= value);
            else if (operator === '>=') rows = rows.filter(row => row[field] >= value);
            else throw new Error('Unexpected comparison: ' + operator);
         }
         return query;
      },
      first: () => Promise.resolve({ count: String(rows.length) }),
      offset: () => rows
   };
   for (const method of ['select', 'from', 'where', 'orderBy', 'limit', 'countDistinct']) {
      query[method] = () => query;
   }
   const db = () => query;
   db.raw = sql => sql;
   db.with = (_, build) => {
      build(query);
      return query;
   };
   return db;
}

describe('monthly tracker summaries and count', () => {
   for (const [scenario, start, end, expected] of [
      ['inside the month', '2026-11-09', '2026-11-15', 1],
      ['crossing into the month', '2026-10-30', '2026-11-05', 1],
      ['crossing out of the month', '2026-11-27', '2026-12-03', 1],
      ['ending on the first day', '2026-10-26', '2026-11-01', 1],
      ['starting on the last day', '2026-11-30', '2026-12-06', 1],
      ['entirely before the month', '2026-10-25', '2026-10-31', 0],
      ['entirely after the month', '2026-12-01', '2026-12-07', 0]
   ]) {
      it(scenario, async () => {
         const rows = await timesheets.getTimesheetSummariesByUserAndMonth(trackerDb(start, end), 9001, 1, november, 10, 0);
         const count = await timesheets.getTimesheetSummariesCountByUserAndMonth(trackerDb(start, end), 9001, 1, november);
         expect(rows).to.have.lengthOf(expected);
         expect(count).to.equal(expected);
      });
   }
});
