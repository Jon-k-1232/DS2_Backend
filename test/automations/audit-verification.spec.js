'use strict';
// Nightly full audit chain verification (migration 064). No database: a knex-shaped stand-in.
const job = require('../../src/automations/automationScripts/auditVerification');
const notifications = require('../../src/endpoints/notifications/notifications-service');

const ACCOUNTS_SQL = /FROM audit_chain_heads UNION SELECT account_id FROM audit_events/;

function fakeDb({ accounts = [1, 2], verification = () => ({ valid: true, checked_events: 3 }), tables = {} } = {}) {
   const calls = [];
   const query = table => {
      const chain = new Proxy({}, { get(_, prop) {
         if (prop === 'first') return async () => { calls.push({ table, op: 'first' }); return (tables[table] || [])[0]; };
         if (prop === 'then') return (resolve) => { calls.push({ table, op: 'select' }); resolve(tables[table] || []); };
         return (...args) => { calls.push({ table, op: prop, args }); return chain; };
      } });
      return chain;
   };
   const raw = async (sql, bindings) => {
      calls.push({ sql, bindings });
      if (ACCOUNTS_SQL.test(sql)) return { rows: accounts.map(account_id => ({ account_id })) };
      if (/ds2_verify_audit/.test(sql)) return { rows: [{ verification: verification(bindings[0]) }] };
      throw new Error('unexpected SQL ' + sql);
   };
   return Object.assign(query, { raw, calls });
}
const quiet = async fn => {
   const errors = [], original = console.error;
   console.error = (...args) => errors.push(args.join(' '));
   try { return { result: await fn(), errors }; } finally { console.error = original; }
};
const on = () => true;

describe('nightly audit chain verification', () => {
   it('stays off unless RUN_SCHEDULED_AUTOMATIONS is on, and touches no database when off', async () => {
      const untouchable = new Proxy(() => {}, { get() { throw new Error('database touched'); }, apply() { throw new Error('database touched'); } });
      // test/setup.js sets RUN_SCHEDULED_AUTOMATIONS=false and NODE_ENV=test: the shared switch is off.
      expect(await job.runNightlyVerification(untouchable)).to.deep.equal([]);
      expect(await job.runNightlyVerification(untouchable, { enabled: () => false })).to.deep.equal([]);
   });

   it('runs the full checkpointing verification for every account with audit events', async () => {
      const db = fakeDb({ accounts: [1, 9001] });
      const { result, errors } = await quiet(() => job.runNightlyVerification(db, { enabled: on }));
      expect(result).to.deep.equal([{ accountId: 1, valid: true, checkedEvents: 3 }, { accountId: 9001, valid: true, checkedEvents: 3 }]);
      expect(db.calls.filter(c => /ds2_verify_audit/.test(c.sql || '')).map(c => [c.sql, c.bindings])).to.deep.equal([
         ['SELECT ds2_verify_audit_full_checkpoint(?::integer) AS verification', [1]],
         ['SELECT ds2_verify_audit_full_checkpoint(?::integer) AS verification', [9001]]]);
      expect(errors).to.deep.equal([]);
      expect(db.calls.some(c => c.table === 'notifications')).to.equal(false);
   });

   it('logs an error and alerts on an invalid account, and keeps going after an account that cannot run', async () => {
      const db = fakeDb({ accounts: [1, 2, 3] });
      const alerts = [];
      const verify = async (handle, accountId, mode) => {
         expect(mode).to.equal('full');
         if (accountId === 2) throw new Error('connection lost');
         return accountId === 1 ? { valid: false, failed_event_id: '77', checked_events: 76, mode: 'full' } : { valid: true, checked_events: 5 };
      };
      const { result, errors } = await quiet(() => job.runNightlyVerification(db, { enabled: on, verify, notify: async (handle, accountId, r) => { alerts.push({ accountId, r }); } }));
      expect(result).to.deep.equal([{ accountId: 1, valid: false, failedEventId: '77' }, { accountId: 2, error: 'connection lost' }, { accountId: 3, valid: true, checkedEvents: 5 }]);
      expect(alerts).to.deep.equal([{ accountId: 1, r: { valid: false, failed_event_id: '77', checked_events: 76, mode: 'full' } }]);
      expect(errors.some(e => e.includes('nightly full verification FAILED for account 1') && e.includes('event 77'))).to.equal(true);
      expect(errors.some(e => e.includes('account 2') && e.includes('connection lost'))).to.equal(true);
   });

   it('a head mismatch (no failed event) is still a failure, and an alert failure does not stop the run', async () => {
      const db = fakeDb({ accounts: [1, 2], verification: id => id === 1 ? { valid: false, checked_events: 10, event_id: '10', hash: 'a'.repeat(64) } : { valid: true, checked_events: 2 } });
      const { result, errors } = await quiet(() => job.runNightlyVerification(db, { enabled: on, notify: async () => { throw new Error('notifications down'); } }));
      expect(result).to.deep.equal([{ accountId: 1, valid: false, failedEventId: null }, { accountId: 2, valid: true, checkedEvents: 2 }]);
      expect(errors.some(e => e.includes('chain head mismatch'))).to.equal(true);
      expect(errors.some(e => e.includes('could not alert') && e.includes('notifications down'))).to.equal(true);
   });

   describe('admin alert', () => {
      let original, sent;
      beforeEach(() => { original = notifications.insertForUsers; sent = []; notifications.insertForUsers = async (db, args) => { sent.push(args); return [{}]; }; });
      afterEach(() => { notifications.insertForUsers = original; });

      it('notifies the account admins through the existing in-app notifications', async () => {
         const db = fakeDb({ tables: { users: [{ user_id: 2 }, { user_id: 5 }] } });
         await job.notifyAdmins(db, 1, { valid: false, failed_event_id: 77, checked_events: 76 });
         expect(sent).to.have.length(1);
         expect(sent[0]).to.include({ accountId: 1, type: 'audit_integrity_failed', title: 'Audit chain verification failed' });
         expect(sent[0].userIds).to.deep.equal([2, 5]);
         expect(sent[0].body).to.include('event 77');
         expect(sent[0].payload).to.deep.equal({ failed_event_id: '77', reason: null, checked_events: 76 });
         const adminFilter = db.calls.find(c => c.table === 'users' && c.op === 'whereRaw');
         expect(adminFilter.args[0]).to.match(/admin','super admin/);
      });

      it('does not repeat an alert that is still unread for the same failure', async () => {
         const db = fakeDb({ tables: { notifications: [{ notification_id: 9 }], users: [{ user_id: 2 }] } });
         expect(await job.notifyAdmins(db, 1, { valid: false, failed_event_id: '77' })).to.deep.equal([]);
         expect(sent).to.deep.equal([]);
         const lookup = db.calls.filter(c => c.table === 'notifications');
         expect(lookup.find(c => c.op === 'where').args[0]).to.deep.equal({ account_id: 1, type: 'audit_integrity_failed' });
         expect(lookup.some(c => c.op === 'whereNull' && c.args[0] === 'read_at')).to.equal(true);
         expect(lookup.find(c => c.op === 'whereRaw').args[1]).to.deep.equal(['77']);
      });
   });
});
