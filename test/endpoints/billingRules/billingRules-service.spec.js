const { fixture, line } = require('./_fixture');
const { resolveRuleBillability, list } = require('../../../src/endpoints/billingRules/billingRules-service');
const subjects = [['work_description', 2, 'Consulting'], ['job_type', 4, 'Annual'], ['job_category', 5, 'Accounts']];

describe('billing rule resolution', () => {
   for (const [kind, id, label] of subjects) {
      it('blocks an explicit false ' + kind, async () => {
         expect(await resolveRuleBillability(fixture([[kind, id, false]]), line))
            .to.deep.equal({ billable: false, reasons: [{ kind, id, label }] });
      });
   }
   it('requires an explicit listed work type for an allowlist business', async () => {
      const db = fixture([], false);
      expect((await resolveRuleBillability(db, line)).reasons[0].kind).to.equal('unlisted_work');
      expect(await resolveRuleBillability(fixture([['work_description', 2, true]], false), line))
         .to.deep.equal({ billable: true, reasons: [] });
   });
   it('keeps a category restriction even for explicitly allowed work and job types', async () => {
      const db = fixture([['work_description', 2, true], ['job_type', 4, true], ['job_category', 5, false]], false);
      expect((await resolveRuleBillability(db, line)).reasons.map(r => r.kind)).to.deep.equal(['job_category']);
   });
   it('ignores rules from other businesses/accounts and job references from other accounts', async () => {
      const db = fixture([['job_type', 4, false], ['job_category', 5, false], ['work_description', 2, false]]);
      db._store.customer_jobs[0].account_id++;
      db._store.billability_rules[1].account_id++;
      db._store.billability_rules[2].billing_entity_id++;
      expect(await resolveRuleBillability(db, line)).to.deep.equal({ billable: true, reasons: [] });
   });
   it('uses the default for an empty selector and shows inherited category restrictions', async () => {
      const result = await list(fixture([['job_category', 5, false]]), line.accountId, '');
      expect(result.entity.billing_entity_id).to.equal(1);
      expect(result.jobTypes[0]).to.include({ categoryId: 5, categoryLabel: 'Accounts', rule: null, effective: false });
      expect(result.workDescriptions[0].effective).to.equal(true);
   });
});
