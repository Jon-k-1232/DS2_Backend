// Audit A2 a3b-D3. The year-end export carries all five net age buckets.
const { csvBuilders } = require('../../../src/endpoints/analytics/analytics-router');

describe('a3b-D3 year-end AR CSV and unknown-age balances', () => {
   it('a3b-D3: an unknown-age balance is printed under an Unknown age column, with zero in every dated bucket', () => {
      // $123.45 of unknown age less a $20.00 issued statement credit owes $103.45.
      const lines = csvBuilders.buildArAgingCsvLines([
         {
            display_name: 'Unknown Age Client',
            bucket_0_30: 0,
            bucket_31_60: 0,
            bucket_61_90: 0,
            bucket_over_90: 0,
            bucket_unknown: 103.45,
            gross_obligations: 123.45,
            statement_credit: 20,
            total_outstanding: 103.45,
            statement_date: new Date(2026, 0, 15),
            most_recent_invoice_date: new Date(2026, 0, 15),
            last_payment_date: null,
            oldest_open_charge_date: null,
            oldest_open_charge_days: null,
            is_customer_active: true
         }
      ]);
      // Preconditions: one header, one data row, no quoted cells, so a plain split lines the cells up with the header.
      expect(lines, 'header plus one row').to.have.length(2);
      const header = lines[0].split(',');
      const cells = lines[1].split(',');
      expect(cells[0], 'the data row is the client').to.equal('Unknown Age Client');
      expect(cells, 'every header has a cell').to.have.length(header.length);
      const column = name => {
         const at = header.findIndex(h => h.trim().toLowerCase() === name.toLowerCase());
         expect(at, `the header has a "${name}" column: ${lines[0]}`).to.be.at.least(0);
         return Number(cells[at]);
      };
      expect(column('Total Owed'), 'Total Owed is the balance net of the credit').to.equal(103.45);
      for (const dated of ['0-30', '31-60', '61-90', '>90']) {
         expect(column(dated), `nothing is dated, so the ${dated} column is zero`).to.equal(0);
      }
      expect(column('Unknown age')).to.equal(103.45);
      const bucketCents = ['0-30', '31-60', '61-90', '>90', 'Unknown age']
         .reduce((sum, name) => sum + Math.round(column(name) * 100), 0);
      expect(bucketCents).to.equal(Math.round(column('Total Owed') * 100));
   });
});
