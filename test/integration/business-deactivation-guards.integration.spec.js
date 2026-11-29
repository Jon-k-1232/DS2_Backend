'use strict';

const { randomUUID } = require('crypto');
const { Scenario, expect, ok, today } = require('./_scenario');

describe('PATCH /billing-entities/:entityID deactivation guards', function () {
   this.timeout(180000);
   const s = new Scenario();

   before(async () => { await s.boot(); });
   after(async () => { await s.close(); });

   async function business(prefix, isDefault = false) {
      const name = 'Deactivation ' + prefix;
      const result = ok(await s.post('/billing-entities', {
         name, legal_name: name, invoice_prefix: prefix, is_default: isDefault,
         reason: 'Create business for deactivation test'
      }, 'admin'));
      return result.entity.billing_entity_id;
   }

   const entityRow = id => s.db('billing_entities').where({ account_id: 1, billing_entity_id: id }).first();
   const deactivate = (row, role = 'admin') => s.req('patch', '/billing-entities/' + row.billing_entity_id, {
      active: false, expectedVersion: row.version, reason: 'Close business'
   }, role);

   async function refused(id, status, role) {
      const before = await entityRow(id);
      expect(before.active).to.equal(true);
      const response = await deactivate(before, role);
      expect(response.status, JSON.stringify(response.body)).to.equal(status);
      expect(await entityRow(id)).to.deep.equal(before);
      return response.body;
   }

   async function issueStatement(id, customer) {
      ok(await s.post('/jobs/createJob/1/1', { entityId: id, job: s.jobBody(customer, 2) }));
      const job = await s.db('customer_jobs').where({
         account_id: 1, customer_id: customer.id, job_type_id: 2
      }).whereNull('parent_job_id').first();
      await s.work(customer, job, 100, { entityId: id });
      await s.finalize([customer], { entityId: id });
      const open = ok(await s.get('/payments/open-obligations?customerId=' + customer.id + '&entityId=' + id));
      expect(open.obligations.map(o => o.openCents)).to.deep.equal([10000]);
      return open;
   }

   it('refuses a business with an open finalized statement', async () => {
      const id = await business('OPEN');
      await issueStatement(id, await s.customer('Open statement client'));
      const body = await refused(id, 409);
      expect(body.message).to.include('This business has open balances or held funds');
   });

   it('refuses a business holding the excess from a Receive payment', async () => {
      const id = await business('CREDIT');
      const customer = await s.customer('Overpaying client');
      const open = await issueStatement(id, customer);
      const receipt = ok(await s.post('/payments/receipts', {
         customerId: customer.id, entityId: id, amount: 125, date: today(), method: 'check',
         reference: 'Overpaid check', ledgerFingerprint: open.ledgerFingerprint,
         allocations: [{ obligationId: open.obligations[0].obligation_id, amount: 100 }]
      }).set('Idempotency-Key', randomUUID()));
      expect(receipt.applied).to.equal('100.00');
      expect(receipt.remainingCredit).to.equal('25.00');
      const body = await refused(id, 409);
      expect(body.code).to.equal('ENTITY_HOLDS_CLIENT_CREDIT');
   });

   it('refuses the default business even when it has no activity', async () => {
      const originalDefault = await s.db('billing_entities').where({ account_id: 1, is_default: true }).first();
      expect(originalDefault, 'fixture default business').to.exist;
      try {
         const id = await business('DEFAULT', true);
         const body = await refused(id, 409);
         expect(body.message).to.equal('Choose another active default business first.');
      } finally {
         // Hand the default back through the route so later specs see the fixture default.
         const current = await s.db('billing_entities').where({ account_id: 1, is_default: true }).first();
         if (!current || current.billing_entity_id !== originalDefault.billing_entity_id) {
            const original = await entityRow(originalDefault.billing_entity_id);
            ok(await s.req('patch', '/billing-entities/' + original.billing_entity_id, {
               is_default: true, expectedVersion: original.version, reason: 'Restore fixture default'
            }, 'admin'), 'restore fixture default');
         }
      }
   });

   it('deactivates an empty non-default business and advances its version', async () => {
      const id = await business('EMPTY');
      const before = await entityRow(id);
      expect(before).to.include({ active: true, is_default: false });
      const response = await deactivate(before);
      expect(response.status, JSON.stringify(response.body)).to.equal(200);
      expect(await entityRow(id)).to.include({ active: false, version: before.version + 1 });
   });

   it('refuses an employee attempting to deactivate an eligible business', async () => {
      await refused(await business('STAFF'), 403, 'staff');
   });

   it('refuses a manager attempting to deactivate an eligible business', async () => {
      const id = await business('MANAGER');
      const staffUser = () => s.db('users').where({ user_id: 3, account_id: 1 });
      const { access_level: originalLevel } = await staffUser().first('access_level');
      await staffUser().update({ access_level: 'Manager' });
      try {
         await refused(id, 403, 'staff');
      } finally {
         await staffUser().update({ access_level: originalLevel });
      }
   });
});