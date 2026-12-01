const { expect } = require('chai');
const { balance } = require('../../../src/endpoints/auditRecord/audit-record-service');

describe('Audit Record history replay', () => {
   it('prices visible jobs and uses recurring occurrence state at each replay step', () => {
      const scope = { account_id: 1, customer_id: 7, billing_entity_id: 3 };
      const job = (id, entityId) => [String(id), { ...scope, customer_job_id: id, billing_entity_id: entityId, job_type_id: 1 }];
      const work = (id, jobId, amount) => [String(id), { ...scope, transaction_id: id, customer_job_id: jobId,
         transaction_date: '2026-09-20', customer_invoice_id: null, is_transaction_billable: true, total_transaction: amount }];
      const occurrence = { ...scope, occurrence_id: 50, transaction_id: 4, state: 'generated' };
      const state = {
         customer_jobs: new Map([job(10, 3), job(11, null), job(12, 4)]),
         customer_transactions: new Map([work(1, 10, 10), work(2, 11, 20), work(3, 12, 40),
            work(4, 10, 80), work(5, null, 160)]),
         recurring_charge_occurrences: new Map([
            ['50', occurrence], ['51', { ...occurrence, occurrence_id: 51, transaction_id: 5 }]
         ])
      };
      const legacy = new Map([['customer_jobs:11', 4]]);
      const replay = () => balance(state, 7, '2026-09-30', 3, legacy).running_balance;

      // Both generated fees bill, including the jobless fee. The shared job
      // contributes $20 despite its legacy attribution. Business 4's job contributes $0.
      expect(replay()).to.equal(270);
      state.recurring_charge_occurrences.set('50', { ...occurrence, state: 'skipped' });
      // Skipping the $80 fee overrides its otherwise visible job.
      expect(replay()).to.equal(190);
   });
});
