/**
 * a2b-D4: flagging a bounced check on an older sent statement with no invoice_issues row
 * records legacy issuance evidence first (captureIssue). On an inactive business the
 * entity guard (migration 058) only accepts those inserts with a ledger reason, so the
 * flag must set the validated actor and reason before its first write.
 *
 * No database: the shared in-memory knex stand-in; the first evidence insert stops the run.
 */
const { expect } = require('chai');
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const exceptions = require('../../../src/endpoints/invoice/invoiceExceptions');

describe('a2b-D4 exception flag sets its ledger reason before recording legacy issuance evidence', () => {
   it('sets the trimmed reason, then inserts invoice_issues', async () => {
      const events = [];
      const stub = buildStubDb({
         customers: [{ account_id: 1, customer_id: 2 }],
         customer_invoices: [{ account_id: 1, customer_id: 2, customer_invoice_id: 10, parent_invoice_id: null, invoice_number: 'INV-10', billing_entity_id: 3 }]
      }, (sql, bindings) => {
         // A legacy sent statement: locked by policy, with no invoice_issues row yet.
         if (/ds2_locked_invoice/.test(sql)) return Promise.resolve({ rows: [{ number: 'INV-10' }] });
         if (/set_config\('ds2\.reason'/.test(sql)) {
            events.push(['reason', bindings[0], bindings[1]]);
            return Promise.resolve({ rows: [{}] });
         }
         return undefined;
      });
      const STOP = new Error('stop at the first evidence write');
      const db = table => {
         const q = stub(table);
         if (table === 'invoice_issues') q.insert = () => { events.push(['invoice_issues insert']); throw STOP; };
         return q;
      };
      db.raw = stub.raw;
      db.transaction = fn => stub.transaction(() => fn(db));

      const error = await caught(exceptions.flag(db, { accountId: 1, invoiceId: 10, actor: 4,
         body: { condition: 'bounced_check', reason: '  Check returned by the bank  ', paymentIds: [5] } }));
      expect(error).to.equal(STOP);
      expect(events).to.deep.equal([['reason', '4', 'Check returned by the bank'], ['invoice_issues insert']]);
   });
});
