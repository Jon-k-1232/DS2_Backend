'use strict';
const { PathScenario, expect, ok } = require('./_path-matrix');
const { randomUUID } = require('crypto');
const { today } = require('./_scenario');
// A business with work still waiting to be billed cannot be deactivated: finalize refuses an
// inactive business and the database guards refuse edits, so that work would be stranded.
describe('D5 deactivating a business that still has open work', function () {
 this.timeout(180000); let s, count = 0;
 const CLIENT = 'Zebra Quartz Holdings';
 const req = (method, url, body, key) => { let r = s.request[method](url).set('Authorization', `Bearer ${s.token('sa')}`); if (key) r = r.set('Idempotency-Key', key); return body === undefined ? r : r.send(body); };
 const deactivate = id => req('patch', `/billing-entities/${id}`, { active: false, expectedVersion: 1, reason: 'D5 deactivate' });
 const entity = async () => {
  const n = count++, prefix = 'DX' + String.fromCharCode(65 + n);
  const id = ok(await req('post', '/billing-entities', { name: `D5 Business ${prefix}`, legal_name: `D5 Business ${prefix} LLC`, invoice_prefix: prefix, address_line1: '20 Scenario Lane', city: 'Phoenix', state: 'AZ', postal_code: '85001', phone: '602-555-0100', email: 'd5@example.test', reason: 'D5 fixture business' })).entity.billing_entity_id;
  const c = await s.customer(`${CLIENT} ${prefix}`);
  ok(await s.post('/jobs/createJob/1/1', { entityId: id, job: s.jobBody(c, 1) }));
  const job = await s.db('customer_jobs').where({ account_id: 1, customer_id: c.id, job_type_id: 1 }).whereNull('parent_job_id').first();
  return { id, c, job };
 };
 const plan = async (id, c, more = {}) => {
  const body = { customerId: c.id, entityId: id, description: 'Monthly services', frequency: 'monthly', billDay: 1, amount: 125, startDate: '2026-01-01', active: true, reason: 'Client agreement', ...more };
  return { body, plan: ok(await req('post', '/recurringCustomer/plans', body, randomUUID())).plan };
 };
 const refuse = async (id, pattern) => { const res = await s.refused(() => deactivate(id), 409, 409, pattern); expect(res.body.message).not.to.include(CLIENT); return res.body.message; };
 before(async () => { s = await new PathScenario().boot(); });
 after(async () => { if (s) await s.close(); });

 it('still deactivates a business with nothing open', async () => {
  const { id } = await entity();
  expect(ok(await deactivate(id)).entity.active).to.equal(false);
 });
 it('refuses while billable work is unbilled, then allows it once the work is gone', async () => {
  const { id, c, job } = await entity();
  const first = await s.work(c, job, 40, { entityId: id });
  const second = await s.work(c, job, 25, { entityId: id });
  const message = await refuse(id, /2 unbilled billable charges/);
  expect(message).not.to.match(/recurring|statement draft/);
  ok(await s.deleteWork(second));
  await refuse(id, /1 unbilled billable charge\b/);
  ok(await s.deleteWork(first));
  ok(await deactivate(id));
 });
 it('refuses while a prepared recurring charge is unbilled, then allows it once skipped', async () => {
  const { id, c } = await entity();
  const { body, plan: saved } = await plan(id, c);
  expect(ok(await req('post', '/recurringCustomer/prepare', { customerId: c.id, entityId: id, billingDate: '2026-01-31' }, randomUUID())).generated).to.equal(1);
  // End the plan so only the prepared charge is open.
  ok(await req('patch', `/recurringCustomer/plans/${saved.recurring_customer_id}`, { ...body, active: false, endDate: '2026-01-31', reason: 'D5 end plan', expectedVersion: saved.version }, randomUUID()));
  const message = await refuse(id, /1 prepared recurring charge/);
  expect(message).not.to.match(/active recurring plan|unbilled billable/);
  const occurrence = await s.db('recurring_charge_occurrences').where({ plan_id: saved.recurring_customer_id }).first();
  ok(await req('post', `/recurringCustomer/occurrences/${occurrence.occurrence_id}/skip`, { reason: 'D5 skip', expectedVersion: occurrence.version }, randomUUID()));
  ok(await deactivate(id));
 });
 it('refuses while a statement draft is open, then allows it once discarded', async () => {
  const { id, c } = await entity();
  const [draft] = await s.db('statement_drafts').insert({ account_id: 1, billing_entity_id: id, customer_id: c.id, work_through_date: today(), transaction_ids: [], occurrence_ids: [],
   ledger_fingerprint: 'd5', totals: JSON.stringify({}), prepared_by_user_id: 1 }).returning('*');
  const message = await refuse(id, /1 statement draft waiting for approval/);
  expect(message).not.to.match(/recurring|unbilled billable/);
  await s.db('statement_drafts').where({ draft_id: draft.draft_id }).update({ status: 'discarded', discarded_reason: 'D5 discard' });
  ok(await deactivate(id));
 });
 it('refuses while a recurring plan is active, then allows it once the plan is ended', async () => {
  const { id, c } = await entity();
  const { body, plan: saved } = await plan(id, c, { startDate: '2027-01-01' });
  const message = await refuse(id, /1 active recurring plan/);
  expect(message).not.to.match(/prepared recurring|unbilled billable/);
  ok(await req('patch', `/recurringCustomer/plans/${saved.recurring_customer_id}`, { ...body, active: false, reason: 'D5 end plan', expectedVersion: saved.version }, randomUUID()));
  ok(await deactivate(id));
 });
 it('names every kind of open work with its count, and no client', async () => {
  const { id, c, job } = await entity();
  await s.work(c, job, 40, { entityId: id });
  await plan(id, c, { startDate: '2027-01-01' });
  await s.db('statement_drafts').insert({ account_id: 1, billing_entity_id: id, customer_id: c.id, work_through_date: today(), transaction_ids: [], occurrence_ids: [],
   ledger_fingerprint: 'd5', totals: JSON.stringify({}), prepared_by_user_id: 1 });
  const message = await refuse(id, /1 unbilled billable charge\b/);
  expect(message).to.match(/1 statement draft waiting for approval/).and.to.match(/1 active recurring plan/);
 });
 it('does not count another business\'s open work', async () => {
  const other = await entity(), mine = await entity();
  await s.work(other.c, other.job, 40, { entityId: other.id });
  await plan(other.id, other.c, { startDate: '2027-01-01' });
  ok(await deactivate(mine.id));
 });
});
