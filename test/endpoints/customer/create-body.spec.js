const express = require('express');
const auth = require('../../../src/endpoints/auth/auth-service');
const customer = require('../../../src/endpoints/customer/customer-router');
const recurringCustomer = require('../../../src/endpoints/recurringCustomer/recurringCustomer-router');

describe('customer creation request bodies', () => {
   const original = { verifyJwt: auth.verifyJwt, getUserRoleByEmail: auth.getUserRoleByEmail };
   let app, dbCalls;
   beforeEach(() => {
      auth.verifyJwt = () => ({ sub: 'fixture' });
      auth.getUserRoleByEmail = async () => ({ access_level: 'admin' });
      dbCalls = 0;
      const db = () => {
         dbCalls++;
         throw new Error('select * from private_table');
      };
      db.transaction = db;
      app = express();
      app.set('db', db);
      app.use((req, res, next) => {
         req.user = { account_id: 1, user_id: 7, access_level: 'admin' };
         next();
      });
      app.use('/customer', customer);
      app.use('/recurringCustomer', recurringCustomer);
   });
   afterEach(() => Object.assign(auth, original));

   for (const [wrapper, path, message] of [
      ['customer', '/customer/createCustomer/1/7', 'Client must be a non-empty object.'],
      ['recurringCustomer', '/recurringCustomer/createRecurringCustomer/1/7', 'Recurring client must be a non-empty object.']
   ]) {
      const post = () => supertest(app).post(path).set('Authorization', 'Bearer fixture');
      it(`requires a ${wrapper} object before accessing the database`, async () => {
         for (const body of [undefined, {}, [], { [wrapper]: null }, { [wrapper]: [] },
            { [wrapper]: 'oops' }, { [wrapper]: false }, { [wrapper]: {} }]) {
            const res = await post().send(body).expect(400);
            expect(res.body).to.deep.equal({ status: 400, message });
         }
         expect(dbCalls).to.equal(0);
      });

      it(`keeps database details out of the ${wrapper} failure response`, async () => {
         const res = await post().send({ [wrapper]: { customerName: 'Example', customerID: 42 } });
         expect(dbCalls).to.equal(1);
         expect(res.body.status).to.equal(500);
         expect(res.body.message).to.match(/client/i);
         expect(res.text).not.to.include('private_table');
      });
   }
});
