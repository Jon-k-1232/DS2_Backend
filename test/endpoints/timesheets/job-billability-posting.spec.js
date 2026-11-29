const scope = require('../../../src/endpoints/billingEntities/entity-context');
const { addNewTransaction } = require('../../../src/endpoints/transactions/sharedTransactionFunctions');
const { buildStubDb } = require('../billingReview/_stubDb');
const { fixture, line } = require('../billingRules/_fixture');

describe('tracker posting to a non-billable job', () => {
   it('stores the time and job version as non-billable and records the job rule on the source', async () => {
      const tables = fixture()._store;
      const account_id = line.accountId;
      Object.assign(tables.customer_jobs[0], { customer_id: 6, is_billable: false });
      tables.users = [{ account_id, user_id: 8 }];
      tables['public.timesheet_entries'] = [{ account_id, timesheet_entry_id: 9, matched_user_id: 8,
         suggested_customer_id: 6, billing_entity_id: 1, ai_payload: { prior: true } }];
      const db = buildStubDb(tables, sql => {
         if (sql.startsWith('SELECT ds2_effective_entity')) return { rows: [{ entity: 1, staff_id: 8 }] };
      });
      const row = await scope.run(1, () => addNewTransaction(db, {
         accountID: account_id, customerID: 6, customerJobID: 3, entityId: 1, loggedForUserID: 8, loggedByUserID: 8,
         timesheetEntryID: 9, selectedGeneralWorkDescriptionID: 2, transactionDate: '2026-11-20',
         transactionType: 'Time', minutes: 7, quantity: 0.2, unitCost: 100, totalTransaction: 20, isTransactionBillable: true
      }));
      expect(row.billableBlockedBy).to.deep.equal([{ kind: 'job', id: 3, label: 'Job: Annual is not billable' }]);
      expect(db._store.customer_transactions[0]).to.include({ source_timesheet_entry_id: 9, is_transaction_billable: false, total_transaction: 20 });
      expect(db._store.customer_jobs[1]).to.include({ parent_job_id: 3, is_billable: false });
      expect(JSON.parse(db._store['public.timesheet_entries'][0].ai_payload)).to.deep.equal({
         prior: true, billableBlockedBy: [{ kind: 'job', id: 3 }]
      });
   });
});
