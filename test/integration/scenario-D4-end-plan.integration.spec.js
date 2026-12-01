'use strict';
const { PathScenario, expect, ok } = require('./_path-matrix');
const { randomUUID } = require('crypto');
const { today } = require('./_scenario');
// Ending a plan through the legacy delete route and the client form's "recurring" uncheck
// must work, and must follow the canonical PATCH /recurringCustomer/plans/:planID rules.
describe('D4 ending a recurring plan from the delete route and the client form', function () {
 this.timeout(180000); let s, e;
 const req = (m, path, b, key = randomUUID()) => { const r = s.request[m]('/recurringCustomer' + path).set('Authorization', 'Bearer ' + s.token()).set('Idempotency-Key', key); return b === undefined ? r : r.send(b); };
 const create = async (name, more = {}) => {
  const c = await s.customer(name);
  const body = { customerId: c.id, entityId: e, description: 'Monthly services', frequency: 'monthly', billDay: 1, amount: 125, startDate: '2026-01-01', active: true, reason: 'Client agreement', ...more };
  return { c, plan: ok(await req('post', '/plans', body)).plan };
 };
 const prepare = async (c, billingDate) => ok(await req('post', '/prepare', { customerId: c.id, entityId: e, billingDate }));
 // Dates are read as text in SQL so the result never depends on the machine's time zone.
 const day = value => (value == null ? null : String(value));
 const planRow = id => s.db('recurring_customers').where({ account_id: 1, recurring_customer_id: id })
  .select('*', s.db.raw("to_char(start_date,'YYYY-MM-DD') as start_day"), s.db.raw("to_char(end_date,'YYYY-MM-DD') as end_day")).first();
 const endings = {
  'delete route': (c, plan) => s.del(`/recurringCustomer/deleteRecurringCustomer/1/${plan.recurring_customer_id}`, {}),
  'client form': (c, plan) => s.put('/customer/updateCustomer/1/1', { customer: { ...c.payload, customerName: c.name + ' edited', recurringCustomerID: plan.recurring_customer_id, isCustomerRecurring: false } })
 };
 before(async () => { s = await new PathScenario().boot(); e = (await s.db('billing_entities').where({ account_id: 1, is_default: true }).first()).billing_entity_id; });
 after(async () => { if (s) await s.close(); });
 for (const [name, end] of Object.entries(endings)) {
  describe(name, () => {
   it('ends a plan that already generated a charge: deactivated at the billing day, charges kept', async () => {
    const { c, plan } = await create(`D4 generated ${name}`);
    expect((await prepare(c, '2026-01-31')).generated).to.equal(1);
    const occurrences = await s.db('recurring_charge_occurrences').where({ plan_id: plan.recurring_customer_id });
    expect(occurrences).to.have.length(1);
    ok(await end(c, plan));
    const row = await planRow(plan.recurring_customer_id);
    expect(row.is_recurring_customer_active).to.equal(false);
    expect(day(row.end_day)).to.equal(today());
    expect(row.version).to.equal(plan.version + 1);
    const after = await s.db('recurring_charge_occurrences').where({ plan_id: plan.recurring_customer_id });
    expect(after.map(o => [o.occurrence_id, o.state, o.transaction_id])).to.deep.equal(occurrences.map(o => [o.occurrence_id, o.state, o.transaction_id]));
    expect(await s.db('customer_transactions').where({ transaction_id: occurrences[0].transaction_id })).to.have.length(1);
    expect((await s.db('customers').where({ account_id: 1, customer_id: c.id }).first()).is_recurring).to.equal(false);
    // The ended plan no longer generates, and Create Invoice is not blocked by it.
    expect((await prepare(c, '2026-03-31')).generated).to.equal(0);
   });
   it('ends a plan that starts in the future without an end date before its start', async () => {
    const { c, plan } = await create(`D4 future ${name}`, { startDate: '2027-01-01' });
    ok(await end(c, plan));
    const row = await planRow(plan.recurring_customer_id);
    expect(row.is_recurring_customer_active).to.equal(false);
    expect(day(row.start_day)).to.equal('2027-01-01');
    expect(row.end_day === null || day(row.end_day) >= '2027-01-01', String(row.end_day)).to.equal(true);
    expect((await s.db('customers').where({ account_id: 1, customer_id: c.id }).first()).is_recurring).to.equal(false);
   });
   it('ends a plan that started today', async () => {
    const { c, plan } = await create(`D4 today ${name}`, { startDate: today() });
    ok(await end(c, plan));
    const row = await planRow(plan.recurring_customer_id);
    expect(row.is_recurring_customer_active).to.equal(false);
    expect(day(row.end_day)).to.equal(today());
   });
  });
 }
 it('saves the other client edits when the form unchecks recurring on a plan with charges', async () => {
  const { c, plan } = await create('D4 form saves edits');
  await prepare(c, '2026-01-31');
  ok(await endings['client form'](c, plan));
  expect((await s.db('customers').where({ account_id: 1, customer_id: c.id }).first()).customer_name).to.equal(c.name + ' edited');
 });
 it('keeps a 4xx status, never 500, when the form names a plan that is not there', async () => {
  const c = await s.customer('D4 missing plan');
  const res = await s.put('/customer/updateCustomer/1/1', { customer: { ...c.payload, customerName: c.name + ' edited', recurringCustomerID: 2147483646, isCustomerRecurring: false } });
  // The client save contract is an HTTP 200 envelope whose body status carries the real error code.
  expect(res.status, JSON.stringify(res.body)).to.equal(200);
  expect(res.body.status, JSON.stringify(res.body)).to.equal(422);
  expect((await s.db('customers').where({ account_id: 1, customer_id: c.id }).first()).customer_name).to.equal(c.name);
 });
 it('ending an already ended plan changes nothing', async () => {
  const { c, plan } = await create('D4 twice');
  ok(await endings['delete route'](c, plan));
  const once = await planRow(plan.recurring_customer_id);
  ok(await endings['delete route'](c, plan));
  expect(await planRow(plan.recurring_customer_id)).to.deep.equal(once);
 });
});
