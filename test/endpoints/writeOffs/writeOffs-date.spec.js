'use strict';
const assert = require('node:assert/strict');
const dayjs = require('dayjs');
const express = require('express');
const request = require('supertest');
const { buildFakeDb } = require('../transactions/_fakeDb');
const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');
const { createWriteOffCore } = require('../../../src/endpoints/writeOffs/writeOffs-logic');
const service = require('../../../src/endpoints/writeOffs/writeOffs-service');
const router = require('../../../src/endpoints/writeOffs/writeOffs-router');
const lists = require('../../../src/utils/listPayload');

const refusal = "A write-off can't be dated after today.";
const create = '/writeOffs/createWriteOffs/1/7';
const update = '/writeOffs/updateWriteOffs/1/7';

describe('write-off billing date', () => {
   let app, db, today, tomorrow, insertCalls;
   const createWriteOff = service.createWriteOff;
   const firstPages = lists.firstPages;
   beforeEach(() => {
      today = billingDateToday();
      tomorrow = dayjs(today).add(1, 'day').format('YYYY-MM-DD');
      db = buildFakeDb({
         customers: [{ account_id: 1, customer_id: 2 }],
         customer_writeoffs: [{ account_id: 1, customer_id: 2, writeoff_id: 3, writeoff_date: '2020-01-01', writeoff_amount: -5 }]
      });
      insertCalls = 0;
      service.createWriteOff = (...args) => { insertCalls++; return createWriteOff(...args); };
      lists.firstPages = async () => ({});
      app = express();
      app.set('db', db);
      app.use(express.json(), (req, res, next) => {
         req.user = { user_id: 7, account_id: 1, access_level: 'admin' };
         next();
      });
      // Exercise the registered handlers after authentication, as in the invoice route specs.
      for (const [method, action] of [['post', 'createWriteOffs'], ['put', 'updateWriteOffs']]) {
         const path = '/' + action + '/:accountID/:userID';
         const { route } = router.stack.find(layer => layer.route?.path === path);
         app[method]('/writeOffs' + path, route.stack.at(-1).handle);
      }
   });
   afterEach(() => {
      service.createWriteOff = createWriteOff;
      lists.firstPages = firstPages;
   });

   for (const [method, path] of [['post', create], ['put', update]]) {
      const submit = fields => request(app)[method](path).send({
         writeOff: { customerID: 2, writeoffID: 3, unitCost: 10, writeoffReason: 'Courtesy', ...fields }
      });
      it(`${method} refuses tomorrow before any ledger writes`, async () => {
         const res = await submit({ selectedDate: tomorrow, customerInvoiceID: 9 }).expect(400);
         expect(res.body).to.deep.equal({ status: 400, message: refusal });
         expect(insertCalls).to.equal(0);
         expect(db._store.customer_writeoffs).to.have.length(1);
         expect(db._store.customer_writeoffs[0].writeoff_amount).to.equal(-5);
         expect(db._store.customer_invoices || []).to.be.empty;
      });
      it(`${method} refuses a malformed client invoice ID before any ledger writes`, async () => {
         const res = await submit({ selectedDate: today, customerInvoiceID: 'oops' }).expect(400);
         expect(res.body).to.deep.equal({ status: 400, message: 'Client invoice ID must be a positive integer or an empty selection.' });
         expect(insertCalls).to.equal(0);
         expect(db._store.customer_writeoffs).to.have.length(1);
      });
      for (const when of ['today', 'yesterday']) {
         it(`${method} accepts ${when}`, async () => {
            const selectedDate = when === 'today' ? today : dayjs(today).subtract(1, 'day').format('YYYY-MM-DD');
            const res = await submit({ selectedDate }).expect(200);
            expect(res.body.committed).to.equal(true);
            expect(res.body.changed.writeoffs[0].writeoff_date).to.equal(selectedDate);
            expect(insertCalls).to.equal(method === 'post' ? 1 : 0);
         });
      }
   }

   it('rejects a future date in direct invoice-linked creation before touching the ledger', async () => {
      const trx = () => { throw new Error('Unexpected ledger query'); };
      trx.isTransaction = true;
      await assert.rejects(createWriteOffCore(trx, {
         accountId: 1,
         writeOffFields: { customer_id: 2, customer_invoice_id: 9, writeoff_amount: -10, writeoff_reason: 'Courtesy', writeoff_date: tomorrow }
      }), { message: refusal, statusCode: 400 });
      expect(insertCalls).to.equal(0);
   });

   it('rejects a whole bulk upsert before insert when a later row is future-dated', () => {
      const bulkDb = { insert() { insertCalls++; } };
      expect(() => service.upsertWriteOffs(bulkDb, [
         { writeoff_date: today }, { writeoff_date: tomorrow + 'T00:00:00+10:00' }
      ])).to.throw(refusal);
      expect(insertCalls).to.equal(0);
   });

   it('passes a batch of past and current billing dates through unchanged', () => {
      const rows = [{ writeoff_date: new Date(2020, 0, 1) }, { writeoff_date: today + 'T23:00:00-07:00' }];
      let inserted;
      const bulkDb = {
         insert(batch) {
            inserted = batch;
            return this;
         },
         into() { return this; },
         onConflict() { return this; },
         merge() { return 2; }
      };
      expect(service.upsertWriteOffs(bulkDb, rows)).to.equal(2);
      expect(inserted).to.equal(rows);
   });
});
