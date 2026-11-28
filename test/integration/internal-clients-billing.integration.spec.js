'use strict';
const { PathScenario, expect, ok } = require('./_path-matrix');

// The firm's own entities (timesheets/internal-customers.js) are never billed. Production
// has years of internal time saved as billable and cleared with write-offs, which made
// Create Invoice offer the firm a credit statement to itself.
describe("Create invoices never bills the firm's own (internal) clients", function () {
   this.timeout(180000);
   let s, internal, client, saved;
   const list = async () => ok(await s.get('/invoices/createInvoice/AccountsWithBalance/1/0')).outstandingBalanceList.activeOutstandingBalancesData;
   const invoicesFor = c => s.db('customer_invoices').where({ account_id: 1, customer_id: c.id });

   before(async () => {
      s = await new PathScenario().boot();
      saved = process.env.INTERNAL_CUSTOMER_IDS;
      internal = await s.customer('Internal Firm Entity');
      client = await s.customer('Ordinary Billing Client');
      // Historical internal time was saved as billable: record it first, then mark the client internal.
      await s.work(internal, await s.job(internal), 120);
      await s.work(client, await s.job(client), 80);
      process.env.INTERNAL_CUSTOMER_IDS = String(internal.id);
   });

   after(async () => {
      if (saved === undefined) delete process.env.INTERNAL_CUSTOMER_IDS;
      else process.env.INTERNAL_CUSTOMER_IDS = saved;
      if (s) await s.close();
   });

   it('leaves internal clients out of the Create invoices list and reports how many', async () => {
      const data = await list();
      const ids = data.activeOutstandingBalances.map(r => Number(r.customer_id));
      expect(ids).to.include(client.id);
      expect(ids).to.not.include(internal.id);
      expect(data.grid.rows.map(r => Number(r.customer_id))).to.not.include(internal.id);
      expect(data.internalExcludedCount).to.equal(1);
   });

   for (const [label, settings] of [['a CSV run', { isCsvOnly: true }], ['finalize', { isFinalized: true, isCsvOnly: true }]]) {
      it(`refuses ${label} for an internal client alone, without writes`, async () => {
         const before = await s.allState();
         const body = ok(await s.post('/invoices/createInvoice/1/1', s.configuration([internal], settings)));
         expect(body.invoicesWithDetail).to.deep.equal([]);
         expect(body.skippedCustomers.map(c => c.customer_id)).to.deep.equal([internal.id]);
         expect(body.skippedCustomers[0]).to.include({ code: 'INTERNAL_CLIENT' });
         expect(body.skippedCustomers[0].reason).to.match(/Internal client/);
         expect(await s.allState()).to.deep.equal(before);
      });
   }

   it('finalizing both bills only the ordinary client and lists the internal one as skipped', async () => {
      const body = await s.finalize([internal, client]);
      expect(body.invoicesWithDetail.map(i => Number(i.customer_id))).to.deep.equal([client.id]);
      expect(body.skippedCustomers.map(c => c.customer_id)).to.deep.equal([internal.id]);
      expect(await invoicesFor(internal)).to.have.length(0);
      expect(await invoicesFor(client)).to.not.have.length(0);
   });
});
