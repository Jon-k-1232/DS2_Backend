'use strict';
// Account-9001 fixture for the scenario-A2-* reproduction specs (audit2 engine / locks / three views).
// The scenario harness (_scenario.js) hard-codes account 1; these specs must touch the synthetic fixture
// account 9001 only. Boot = the guarded ds2_scenarios reset (which seeds account 1, never touched here) plus
// test/fixtures/seed.sql (account 9001, its default business, users 90011-90014, job types, work descriptions)
// plus one synthetic Super Admin for account 9001. Every read, write, route call and maintenance call below
// carries account 9001 and that Super Admin; nothing queries or writes account 1.
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { PathScenario, expect, ok } = require('./_path-matrix');
const { today, ago, money } = require('./_scenario');

const ACCOUNT = 9001;
const ACTOR = 90019;      // synthetic Super Admin created by boot()
const STAFF = 90011;      // seed.sql employee the work is logged for
const JOB_TYPE = 900201;  // seed.sql '1040 Individual Return'
const JOB_TYPE_2 = 900202;
const WORK_DESCRIPTION = 90031;
const ACTOR_EMAIL = 'a2-super-admin@example.test';
const SEED = path.join(__dirname, '..', 'fixtures', 'seed.sql');
const U = `/${ACCOUNT}/${ACTOR}`;

class A2Scenario extends PathScenario {
   async boot() {
      await super.boot();
      await this.db.raw(fs.readFileSync(SEED, 'utf8'));
      expect(await this.db('accounts').where({ account_id: ACCOUNT }).first(), 'fixture account 9001 seeded').to.exist;
      await this.db('users').insert({ user_id: ACTOR, account_id: ACCOUNT, email: ACTOR_EMAIL, display_name: 'A2 Fixture Super Admin', job_title: 'Fixture',
         cost_rate: 1, billing_rate: 1, access_level: 'Super Admin', is_user_active: true });
      await this.db('accounts').where({ account_id: ACCOUNT }).whereNull('account_invoice_template_option').update({ account_invoice_template_option: 'template_one' });
      this.account = ACCOUNT;
      this.entityId = (await this.db('billing_entities').where({ account_id: ACCOUNT, is_default: true }).first()).billing_entity_id;
      return this;
   }
   token() { return jwt.sign({ user_id: ACTOR }, process.env.JWT_SECRET, { subject: ACTOR_EMAIL, expiresIn: '2h', algorithm: 'HS256' }); }
   // Every request is the account-9001 Super Admin. The inherited helpers that only call routes (preview, finalize,
   // files, configuration) keep their account-1 URL literals; they are rewritten here.
   req(method, url, body) {
      let r = this.request[method](url.replace(/\/1\/1(?=\?|$)/, U)).set('Authorization', `Bearer ${this.token()}`);
      return require('./_audit-request')(body === undefined ? r : r.send(body), this.db, ACTOR);
   }
   customerBody(name, more = {}) { return { ...super.customerBody(name), accountID: ACCOUNT, userID: ACTOR, ...more }; }
   async customer(name, more = {}) {
      const payload = this.customerBody(name, more);
      ok(await this.post(`/customer/createCustomer${U}`, { customer: payload }));
      const c = await this.db('customers').where({ account_id: ACCOUNT, display_name: name }).first();
      expect(c, name).to.exist;
      const info = await this.db('customer_information').where({ account_id: ACCOUNT, customer_id: c.customer_id }).first();
      c.id = c.customer_id; c.info = info; c.payload = { ...payload, customerID: c.id, customerInfoID: info.customer_info_id }; c.name = name;
      return c;
   }
   jobBody(c, type = JOB_TYPE, more = {}) { return { ...super.jobBody(c, type), accountID: ACCOUNT, userID: ACTOR, ...more }; }
   async job(c, type = JOB_TYPE, entityId) {
      ok(await this.post(`/jobs/createJob${U}`, { ...(entityId ? { entityId } : {}), job: this.jobBody(c, type) }));
      return this.db('customer_jobs').where({ account_id: ACCOUNT, customer_id: c.id, job_type_id: type }).whereNull('parent_job_id').first();
   }
   transaction(c, job, amount, more = {}) {
      return { ...super.transaction(c, job, amount), accountID: ACCOUNT, loggedByUserID: ACTOR, loggedForUserID: STAFF, selectedGeneralWorkDescriptionID: WORK_DESCRIPTION, ...more };
   }
   async work(c, job, amount, more = {}) {
      const payload = this.transaction(c, job, amount, more);
      const before = await this.db('customer_transactions').where({ account_id: ACCOUNT, customer_id: c.id }).max({ id: 'transaction_id' }).first();
      ok(await this.post(`/transactions/createTransaction${U}`, { transaction: payload }));
      const rows = await this.db('customer_transactions').where('transaction_id', '>', before.id || 0).where({ account_id: ACCOUNT, customer_id: c.id });
      expect(rows).to.have.lengthOf(1);
      expect(money(rows[0].total_transaction)).to.equal(amount);
      rows[0].payload = { ...payload, transactionID: rows[0].transaction_id };
      return rows[0];
   }
   async pay(c, amount, more = {}) {
      const before = await this.db('customer_payments').where({ account_id: ACCOUNT, customer_id: c.id }).max({ id: 'payment_id' }).first();
      const body = ok(await this.post(`/payments/createPayment${U}`, { payment: this.payment(c, amount, more) }));
      const row = await this.db('customer_payments').where('payment_id', '>', before.id || 0).where({ account_id: ACCOUNT, customer_id: c.id }).first();
      return { row, body };
   }
   async retainer(c, amount, more = {}) {
      ok(await this.post(`/retainers/createRetainer${U}`, { retainer: { customerID: c.id, unitCost: amount, typeOfHold: 'Retainer', displayName: 'A2 fixture funds', ...more } }));
      return this.db('customer_retainers_and_prepayments').where({ account_id: ACCOUNT, customer_id: c.id }).whereNull('parent_retainer_id').orderBy('retainer_id', 'desc').first();
   }
   // Latest statement parent of a client (optionally in one business).
   newestParent(c, entityId) {
      const q = this.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: c.id }).whereNull('parent_invoice_id');
      if (entityId) q.where({ billing_entity_id: entityId });
      return q.orderBy('customer_invoice_id', 'desc').first();
   }
}

module.exports = { A2Scenario, ACCOUNT, ACTOR, STAFF, JOB_TYPE, JOB_TYPE_2, WORK_DESCRIPTION, U, today, ago, money, expect, ok };
