const { expect } = require('chai');
const { printedJobRows } = require('../../src/pdfCreator/templateOne/templateFunctions/templateOneTransactions');

const row = (jobID, jobDescription, jobTotal) => ({ jobID, jobDescription, jobTotal });
const sum = rows => Math.round(rows.reduce((total, r) => total + Number(r.jobTotal) * 100, 0)) / 100;

describe('statement job rows', () => {
   it('merges job codes of the same description and keeps the newest code', () => {
      const rows = [row(53801, 'Monthly Accounting Services', 0), row(54668, 'Monthly Accounting Services', 473), row(54615, 'Monthly Accounting Services', 27), row(29688, 'Other Miscellaneous Services', 0)];
      expect(printedJobRows(rows)).to.deep.equal([row(54668, 'Monthly Accounting Services', 500)]);
   });

   it('drops rows that net to zero and keeps credits', () => {
      const rows = [row(1, 'A', 100), row(2, 'A', -100), row(3, 'B', -25.5), row(null, 'C', 0.1), row(null, 'C', 0.2)];
      expect(printedJobRows(rows)).to.deep.equal([row(3, 'B', -25.5), row(null, 'C', 0.3)]);
      expect(sum(printedJobRows(rows))).to.equal(sum(rows));
   });

   it('does not change the records passed in', () => {
      const rows = [row(1, 'A', 1), row(2, 'A', 2)];
      printedJobRows(rows);
      expect(rows).to.deep.equal([row(1, 'A', 1), row(2, 'A', 2)]);
   });
});
