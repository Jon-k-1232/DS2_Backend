/**
 * PUT /account/updateAccount field validation (review of eaa4f53..23d1369).
 *
 * Unit spec: no database. A stub knex records every update, so each refused
 * input proves "400 and nothing written", and each accepted input proves the
 * normalized value is what reaches the UPDATE.
 */
const express = require('express');
const supertest = global.supertest || require('supertest');
const accountRouter = require('../../../src/endpoints/account/account-router');
const authService = require('../../../src/endpoints/auth/auth-service');

const ACCOUNT_ID = 9001;

// Minimal knex stand-in for the two calls this route makes:
//   current account lookup: db('accounts').where().first() -> row
//   accountService.updateAccount: trx('accounts').where().update().returning() -> [row]
const makeDb = (storedRow = { account_id: ACCOUNT_ID, account_type: 'business', storage_slug: 'scenario_firm' }) => {
   const calls = { updates: [], reads: 0 };
   const db = table => ({
      where(column, value) {
         this.matchesAccount = table === 'accounts' && column === 'account_id' && value === storedRow?.account_id;
         return this;
      },
      first() {
         calls.reads += 1;
         return Promise.resolve(this.matchesAccount ? storedRow : undefined);
      },
      andWhere() { return this; },
      update(fields) {
         calls.updates.push({ table, fields });
         return { returning: () => Promise.resolve([{ ...fields }]) };
      }
   });
   db.transaction = async work => work(db);
   db.calls = calls;
   return db;
};

const makeApp = db => {
   const app = express();
   app.set('db', db);
   app.use((req, res, next) => {
      req.user = { account_id: ACCOUNT_ID, user_id: 1, access_level: 'admin' };
      next();
   });
   app.use('/account', accountRouter);
   return app;
};

const put = (db, account) =>
   supertest(makeApp(db)).put('/account/updateAccount').set('Authorization', 'Bearer stub').send({ account });

describe('PUT /account/updateAccount field validation', () => {
   const originals = {};
   before(() => {
      originals.verifyJwt = authService.verifyJwt;
      originals.getUserRoleByEmail = authService.getUserRoleByEmail;
      authService.verifyJwt = () => ({ sub: 'admin@unit.test' });
      authService.getUserRoleByEmail = async () => ({ access_level: 'Admin' });
   });
   after(() => {
      authService.verifyJwt = originals.verifyJwt;
      authService.getUserRoleByEmail = originals.getUserRoleByEmail;
   });

   const expectRefused = async (db, account, message) => {
      const res = await put(db, account);
      expect(res.status, JSON.stringify(account)).to.equal(400);
      expect(res.body.message).to.match(message);
      expect(db.calls.updates, `nothing written for ${JSON.stringify(account)}`).to.have.lengthOf(0);
   };

   const expectSaved = async (db, account) => {
      const res = await put(db, account);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(db.calls.updates).to.have.lengthOf(1);
      expect(db.calls.updates[0].table).to.equal('accounts');
      return db.calls.updates[0].fields;
   };

   describe('finding 1: account_type is NOT NULL', () => {
      for (const blank of ['', '   ', null]) {
         it(`refuses an explicit ${JSON.stringify(blank)} type with 400 instead of a NOT NULL 500`, async () => {
            await expectRefused(makeDb(), { account_type: blank }, /^Account type must be Business or Individual\.$/);
         });
      }

      it('still accepts a save that omits account_type, and leaves the column out of the UPDATE', async () => {
         const fields = await expectSaved(makeDb(), { account_statement: 'Thank you.' });
         expect(fields).to.not.have.property('account_type');
         expect(fields.account_statement).to.equal('Thank you.');
         expect(fields.account_id).to.equal(ACCOUNT_ID);
      });
   });

   describe('finding 2: interest rate takes only a number or numeric string', () => {
      for (const bad of [true, false, [], [5], {}, 'abc', '1.5abc', '1e3', 'Infinity', '1e999', '150', 101, -1, '-0.5']) {
         it(`refuses ${JSON.stringify(bad)}`, async () => {
            await expectRefused(makeDb(), { account_invoice_interest_rate: bad }, /0 to 100/);
         });
      }

      for (const [input, saved] of [[1.5, 1.5], [0, 0], [100, 100], ['  2.25 ', 2.25], ['0', 0], ['100', 100], ['.5', 0.5], ['1e1', 10], [' 2.5E1 ', 25], ['1e-1', 0.1], ['0x10', 16]]) {
         it(`saves ${JSON.stringify(input)} as ${saved}`, async () => {
            const fields = await expectSaved(makeDb(), { account_invoice_interest_rate: input });
            expect(fields.account_invoice_interest_rate).to.equal(saved);
         });
      }

      for (const clear of [null, '', '   ']) {
         it(`clears the rate for ${JSON.stringify(clear)}`, async () => {
            const fields = await expectSaved(makeDb(), { account_invoice_interest_rate: clear });
            expect(fields.account_invoice_interest_rate).to.equal(null);
         });
      }
   });

   describe('finding 3: name, type and template must be strings', () => {
      for (const bad of [true, 123, ['Acme'], { name: 'Acme' }, null]) {
         it(`refuses account_name ${JSON.stringify(bad)}`, async () => {
            await expectRefused(makeDb(), { account_name: bad }, /Business name is required/);
         });
      }

      for (const bad of [['Business'], true, 1, { type: 'Business' }]) {
         it(`refuses account_type ${JSON.stringify(bad)}`, async () => {
            await expectRefused(makeDb(), { account_type: bad }, /Business or Individual/);
         });
      }

      for (const bad of [true, ['template_one'], 1, {}, null]) {
         it(`refuses account_invoice_template_option ${JSON.stringify(bad)}`, async () => {
            await expectRefused(makeDb(), { account_invoice_template_option: bad }, /invoice template/);
         });
      }

      // An array holding null used to crash the sanitizer (Object.entries(null)) and return 500.
      for (const [field, message] of [
         ['account_name', /Business name is required/],
         ['account_type', /Business or Individual/],
         ['account_invoice_template_option', /invoice template/],
         ['account_invoice_interest_rate', /0 to 100/]
      ]) {
         it(`refuses ${field} [null] with 400, not a sanitizer 500`, async () => {
            await expectRefused(makeDb(), { [field]: [null] }, message);
         });
      }

      it('saves trimmed/normalized string values', async () => {
         const db = makeDb();
         const fields = await expectSaved(db, {
            account_name: '  Acme Advisory  ',
            account_type: ' Individual ',
            account_invoice_template_option: ' template_one '
         });
         expect(fields.account_name).to.equal('Acme Advisory');
         expect(fields.account_type).to.equal('individual');
         expect(fields.account_invoice_template_option).to.equal('template_one');
         expect(db.calls.reads, 'a Business/Individual type needs no row read').to.equal(0);
      });

      it('still lets the template be cleared with ""', async () => {
         for (const clear of ['', '   ']) {
            const fields = await expectSaved(makeDb(), { account_invoice_template_option: clear });
            expect(fields.account_invoice_template_option).to.equal(null);
         }
      });
   });

   describe('finding 4: echoing a stored legacy account_type', () => {
      const legacyRow = { account_id: ACCOUNT_ID, account_type: 'Partnership', storage_slug: 'scenario_firm' };

      // The legacy echo is accepted but account_type is left out of the UPDATE, so a concurrent
      // change of the stored type (read happens outside the write transaction) is never undone.
      it('accepts the stored legacy type and leaves the column untouched', async () => {
         const db = makeDb(legacyRow);
         const fields = await expectSaved(db, { account_name: 'Acme', account_type: 'Partnership' });
         expect(fields).to.not.have.property('account_type');
         expect(fields.account_name).to.equal('Acme');
         expect(db.calls.reads).to.equal(1);
      });

      it('saves settings for an account with no address row when its legacy type is echoed', async () => {
         const db = makeDb(legacyRow);
         // An inner join against this account's empty address table returns no rows.
         db.select = () => ({ from: () => ({ join: () => ({ where: async () => [] }) }) });
         const fields = await expectSaved(db, { account_type: 'Partnership', account_statement: 'Thank you.' });
         expect(fields).to.deep.equal({ account_id: ACCOUNT_ID, account_statement: 'Thank you.' });
      });

      it('matches case-insensitively and still leaves the column untouched', async () => {
         const fields = await expectSaved(makeDb(legacyRow), { account_type: '  partnership ' });
         expect(fields).to.not.have.property('account_type');
         expect(fields.account_id).to.equal(ACCOUNT_ID);
      });

      it('still refuses a different non-standard type', async () => {
         await expectRefused(makeDb(legacyRow), { account_type: 'LLC' }, /Business or Individual/);
      });

      it('still refuses a legacy-looking type when the stored type is standard', async () => {
         await expectRefused(makeDb(), { account_type: 'Partnership' }, /Business or Individual/);
      });

      it('refuses a non-standard type when the account row cannot be read', async () => {
         await expectRefused(makeDb(null), { account_type: 'Partnership' }, /Business or Individual/);
      });

      it('reads the account row once when both the legacy type and the logo need it', async () => {
         const db = makeDb(legacyRow);
         const res = await put(db, { account_type: 'Partnership', account_company_logo: 'someone_else/app/assets/logo.png' });
         expect(res.status).to.equal(400);
         expect(res.body.message).to.equal('Invalid logo file key.');
         expect(db.calls.reads).to.equal(1);
         expect(db.calls.updates).to.have.lengthOf(0);
      });
   });
});
