const { billedHours, computeTimeAmounts, priceQuantity } = require('../../../src/utils/timeAmounts');
const { validateTransactionPrice } = require('../../../src/endpoints/transactions/transactionPricing');
const { parseDurationMinutes } = require('../../../src/endpoints/timesheets/timesheetProcessingLogic/validations/parseDuration');
const { _computeTimeAmounts } = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
describe('manual six-minute policy at duration boundaries', () => {
   for(const [minutes,quantity,totalTransaction] of [[1,.1,13.75],[6,.1,13.75],[7,.2,27.5],[14,.3,41.25],[15,.3,41.25],[16,.3,41.25],[59,1,137.5],[60,1,137.5],[61,1.1,151.25]]) {
      it(`${minutes} minutes -> ${quantity}h -> $${totalTransaction}`,()=>{
         const expected={quantity,unitCost:137.5,totalTransaction};
         expect(computeTimeAmounts(minutes,137.5)).to.deep.equal(expected);
         expect(_computeTimeAmounts(parseDurationMinutes(`${minutes}m`),137.5)).to.deep.equal(expected);
         expect(validateTransactionPrice({transactionType:'Time',minutes,...expected})).to.include(expected);
      });
   }
   it('rounds the half cent once, matching direct entry and ingestion',()=>{
      expect(priceQuantity(.3,1.15)).to.equal(.35);
      expect(computeTimeAmounts(15,1.15).totalTransaction).to.equal(.35);
   });
   for(const minutes of [true,[],{},' ','Infinity',-1]) it(`rejects malformed duration ${JSON.stringify(minutes)}`,()=>{
      expect(()=>validateTransactionPrice({transactionType:'Time',minutes,quantity:.1,unitCost:10,totalTransaction:1})).to.throw(/6-minute/);
   });
});

describe('business billing increments', () => {
   it('preserves every six-minute result and rounds five-minute hours to four decimals', () => {
      for (let m = 1; m <= 120; m++) {
         expect(billedHours(m)).to.equal(Math.ceil(m / 6) / 10);
         expect(billedHours(m, 6)).to.equal(Math.ceil(m / 6) / 10);
         expect(billedHours(m, 5)).to.equal(Number((Math.ceil(m / 5) * 5 / 60).toFixed(4)));
      }
      for (const [increment, hours] of [[1, 0.1167], [10, 0.1667], [15, 0.25]]) {
         expect(billedHours(7, increment)).to.equal(hours);
      }
   });

   it('prices seven minutes from the stored five-minute quantity and rounds once to cents', () => {
      const amounts = _computeTimeAmounts(7, 137.50, 5);
      expect(amounts).to.deep.equal({ quantity: 0.1667, unitCost: 137.50, totalTransaction: 22.92 });
      const input = { transactionType: 'Time', minutes: 7, ...amounts };
      expect(validateTransactionPrice(input, 5)).to.deep.equal(input);
      expect(() => validateTransactionPrice(input, 6)).to.throw('6-minute increments');
   });

   it('sums stored four-decimal quantities without rounding each entry to hundredths', () => {
      const { fetchUserTime } = require('../../../src/endpoints/transactions/transactionLogic');
      const line = { logged_for_user_id: 1, transaction_type: 'Time', display_name: 'Client', job_description: 'Review', quantity: '0.1667' };
      const [staff] = fetchUserTime([{ user_id: 1 }], [line, line], 'Time');
      expect(staff.time).to.equal(0.3334);
      expect(staff.customers[0].time).to.equal(0.3334);
      expect(staff.customers[0].jobs[0].time).to.equal(0.3334);
   });

   it('checks the SQL snapshot uses the business setting and retains the stored-value guards', () => {
      const sql = require('fs').readFileSync(require('path').join(__dirname, '../../../migrations/061.billing_increment.sql'), 'utf8');
      expect(sql).to.match(/round\(ceil\(minutes \/ increment_minutes\) \* increment_minutes \/ 60, 4\)/);
      expect(sql).to.include('SELECT b.billing_increment_minutes FROM billing_entities b');
      expect(sql).to.include('b.account_id=aid AND (b.billing_entity_id=p.entity_id OR (p.entity_id IS NULL AND b.is_default))');
      const reassignment = sql.split('ELSIF (NEW.billing_entity_id, NEW.entity) IS DISTINCT FROM (OLD.billing_entity_id, OLD.entity) THEN')[1].split('END IF;')[0];
      expect(reassignment).to.include('old_increment_minutes:=ds2_tracker_billing_increment(OLD.account_id,OLD.timesheet_entry_id,OLD.billing_entity_id,OLD.entity)');
      expect(reassignment).to.include('increment_minutes:=ds2_tracker_billing_increment(NEW.account_id,NEW.timesheet_entry_id,NEW.billing_entity_id,NEW.entity)');
      expect(reassignment).to.include('recompute:=increment_minutes IS DISTINCT FROM old_increment_minutes');
      expect(sql).to.include('round(ds2_billed_hours(NEW.duration,increment_minutes)*NEW.billing_rate_snapshot,2)');
      expect(sql).to.include('NEW.standard_value_snapshot:=OLD.standard_value_snapshot');
      expect(sql).to.include('NEW.actual_duration_minutes:=OLD.actual_duration_minutes');
   });
});
