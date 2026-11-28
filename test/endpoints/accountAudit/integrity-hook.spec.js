'use strict';
// Domino guard hook: a check is queued once, after the OUTER commit, never for rolled-back work.
const { EventEmitter } = require('events');
const tracker = require('../../../src/utils/integrityTracker');
const hook = require('../../../src/utils/integrityHook');
const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');
const { storage } = require('../../../src/utils/auditContext');

const tick = () => new Promise(resolve => setImmediate(resolve));
const send = (connection, sql) => tracker.observe(connection, tracker.classify(sql)); // what the query hook does after a statement succeeds
const scope = (accountId, customerId, entityId = null) => ({ accountId, customerId, entityId });

describe('integrity tracker: transaction control statements', () => {
   it('recognizes the statements knex sends and ignores ordinary queries', () => {
      expect(tracker.classify('BEGIN;')).to.deep.equal({ kind: 'begin', name: null });
      expect(tracker.classify('SAVEPOINT trx2;')).to.deep.equal({ kind: 'savepoint', name: 'trx2' });
      expect(tracker.classify('RELEASE SAVEPOINT trx2;')).to.deep.equal({ kind: 'release', name: 'trx2' });
      expect(tracker.classify('ROLLBACK TO SAVEPOINT trx2;')).to.deep.equal({ kind: 'rollbackTo', name: 'trx2' });
      expect(tracker.classify('COMMIT;')).to.deep.equal({ kind: 'commit', name: null });
      expect(tracker.classify('ROLLBACK;')).to.deep.equal({ kind: 'rollback', name: null });
      for (const sql of ['SELECT 1', 'select begin_date from t', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'UPDATE t SET a=1', undefined, null, 5]) {
         expect(tracker.classify(sql), String(sql)).to.equal(null);
      }
   });
});

describe('integrity tracker: what survives to the outer commit', () => {
   let sunk, previous;
   beforeEach(() => { previous = tracker.getSink(); sunk = []; tracker.setSink(scopes => sunk.push(scopes)); });
   afterEach(() => tracker.setSink(previous));

   it('hands each client over once, after the outer COMMIT, with every business the writes named', () => {
      const c = {};
      send(c, 'BEGIN;');
      expect(tracker.note(c, scope(9001, 7, 1))).to.equal(true);
      expect(tracker.note(c, scope(9001, 7, 2))).to.equal(true);
      expect(tracker.note(c, scope(9001, 8))).to.equal(true);
      expect(sunk).to.deep.equal([]); // nothing before the commit
      send(c, 'COMMIT;');
      expect(sunk).to.have.length(1);
      expect(sunk[0].map(s => [s.customerId, s.entityIds])).to.deep.equal([[7, [1, 2]], [8, []]]);
   });

   it('queues nothing when the outer transaction rolls back', () => {
      const c = {};
      send(c, 'BEGIN;'); tracker.note(c, scope(9001, 7)); send(c, 'ROLLBACK;');
      expect(sunk).to.deep.equal([]);
      send(c, 'COMMIT;'); // a stray commit with nothing tracked
      expect(sunk).to.deep.equal([]);
   });

   it('queues nothing for work inside a savepoint that was rolled back, even though the outer transaction commits', () => {
      const c = {};
      send(c, 'BEGIN;'); tracker.note(c, scope(9001, 6));
      send(c, 'SAVEPOINT trx2;'); tracker.note(c, scope(9001, 7)); send(c, 'ROLLBACK TO SAVEPOINT trx2;');
      tracker.note(c, scope(9001, 8)); // the savepoint is still open after ROLLBACK TO; later work belongs to it
      send(c, 'RELEASE SAVEPOINT trx2;'); send(c, 'COMMIT;');
      expect(sunk[0].map(s => s.customerId)).to.deep.equal([6, 8]);
   });

   it('does not treat a RELEASED savepoint as a commit: the outer rollback still discards its work', () => {
      const c = {};
      send(c, 'BEGIN;'); send(c, 'SAVEPOINT trx2;'); tracker.note(c, scope(9001, 7)); send(c, 'RELEASE SAVEPOINT trx2;');
      expect(sunk).to.deep.equal([]);
      send(c, 'ROLLBACK;');
      expect(sunk).to.deep.equal([]);
   });

   it('keeps work from a released savepoint when the outer transaction commits', () => {
      const c = {};
      send(c, 'BEGIN;'); send(c, 'SAVEPOINT trx2;'); tracker.note(c, scope(9001, 7)); send(c, 'RELEASE SAVEPOINT trx2;'); send(c, 'COMMIT;');
      expect(sunk[0].map(s => s.customerId)).to.deep.equal([7]);
   });

   it('discards nested savepoint work when an enclosing savepoint is rolled back', () => {
      const c = {};
      send(c, 'BEGIN;'); send(c, 'SAVEPOINT a;'); send(c, 'SAVEPOINT b;'); tracker.note(c, scope(9001, 7)); send(c, 'RELEASE SAVEPOINT b;');
      send(c, 'ROLLBACK TO SAVEPOINT a;'); send(c, 'COMMIT;');
      expect(sunk).to.deep.equal([]);
   });

   it('tracks connections independently and starts clean at every BEGIN', () => {
      const a = {}, b = {};
      send(a, 'BEGIN;'); send(b, 'BEGIN;'); tracker.note(a, scope(9001, 7)); tracker.note(b, scope(9001, 8));
      send(b, 'ROLLBACK;'); send(a, 'COMMIT;');
      expect(sunk.map(s => s.map(x => x.customerId))).to.deep.equal([[7]]);
      send(a, 'BEGIN;'); tracker.note(a, scope(9001, 9)); send(a, 'BEGIN;'); send(a, 'COMMIT;'); // an abandoned transaction's notes never leak into the next
      expect(sunk).to.have.length(1);
   });

   it('says it could not record a write that is not inside a tracked transaction', () => {
      expect(tracker.note({}, scope(9001, 7))).to.equal(false);
      expect(tracker.note(null, scope(9001, 7))).to.equal(false);
   });
});

describe('integrity hook: noteFinancialWrite', () => {
   const original = checks.queueClientCheck;
   let queued;
   beforeEach(() => { queued = []; checks.queueClientCheck = (a, c, db, entityIds) => { queued.push([a, c, db, entityIds]); return true; }; });
   afterEach(() => { checks.queueClientCheck = original; });
   const trxOn = connection => ({ client: { connection }, isTransaction: true });

   it('queues a client once, after the outer commit, for the business the request is scoped to', async () => {
      const c = {};
      send(c, 'BEGIN;');
      await storage.run({ billingEntityId: 2 }, async () => {
         hook.noteFinancialWrite(trxOn(c), 9001, 7);
         hook.noteFinancialWrite(trxOn(c), 9001, 7);
         hook.noteFinancialWrite(trxOn(c), 9001, 8);
      });
      await tick();
      expect(queued).to.deep.equal([]); // still inside the transaction
      send(c, 'COMMIT;');
      expect(queued).to.deep.equal([[9001, 7, null, [2]], [9001, 8, null, [2]]]);
   });

   it('queues nothing when the transaction, or the savepoint the write was in, rolls back', () => {
      const c = {};
      send(c, 'BEGIN;'); hook.noteFinancialWrite(trxOn(c), 9001, 7); send(c, 'ROLLBACK;');
      send(c, 'BEGIN;'); send(c, 'SAVEPOINT s1;'); hook.noteFinancialWrite(trxOn(c), 9001, 8); send(c, 'ROLLBACK TO SAVEPOINT s1;'); send(c, 'COMMIT;');
      send(c, 'BEGIN;'); send(c, 'SAVEPOINT s2;'); hook.noteFinancialWrite(trxOn(c), 9001, 9); send(c, 'RELEASE SAVEPOINT s2;'); send(c, 'ROLLBACK;');
      expect(queued).to.deep.equal([]);
   });

   it('does not also arm the response fallback for a write the connection already tracks', async () => {
      const c = {};
      const res = Object.assign(new EventEmitter(), { statusCode: 200 });
      send(c, 'BEGIN;');
      await storage.run({}, async () => {
         hook.afterResponse({ method: 'POST', app: { get: () => ({ marker: true }) } }, res, () => {});
         hook.noteFinancialWrite(trxOn(c), 9001, 7);
      });
      send(c, 'ROLLBACK;');
      res.emit('finish');
      expect(queued).to.deep.equal([]); // rolled back: neither path queues it
   });

   it('falls back to the successful response only when no transaction can be tracked', async () => {
      const db = { marker: true };
      const res = Object.assign(new EventEmitter(), { statusCode: 200 });
      const req = { method: 'POST', app: { get: () => db } };
      await storage.run({ billingEntityId: 3 }, async () => {
         let nexted = false;
         hook.afterResponse(req, res, () => { nexted = true; });
         expect(nexted).to.equal(true);
         hook.noteFinancialWrite({}, 9001, 7);
      });
      res.emit('finish');
      expect(queued).to.deep.equal([[9001, 7, db, [3]]]);
   });

   it('queues nothing for a failed response or a read', async () => {
      const failed = Object.assign(new EventEmitter(), { statusCode: 409 });
      await storage.run({}, async () => {
         hook.afterResponse({ method: 'POST', app: { get: () => null } }, failed, () => {});
         hook.noteFinancialWrite({}, 9001, 7);
      });
      failed.emit('finish');
      const read = Object.assign(new EventEmitter(), { statusCode: 200 });
      let nexted = false;
      hook.afterResponse({ method: 'GET' }, read, () => { nexted = true; });
      expect(nexted).to.equal(true);
      expect(read.listenerCount('finish')).to.equal(0);
      expect(queued).to.deep.equal([]);
   });

   it('is a no-op for bad input and never throws into a save', () => {
      expect(() => hook.noteFinancialWrite({}, 9001, 7)).to.not.throw();
      expect(() => hook.noteFinancialWrite(null, 9001, 7)).to.not.throw();
      expect(() => hook.noteFinancialWrite({ get client() { throw new Error('x'); } }, 9001, 7)).to.not.throw();
      expect(() => hook.noteFinancialWrite({}, 'x', -1)).to.not.throw();
      expect(queued).to.deep.equal([]);
   });
});
