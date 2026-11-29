const notificationsService = require('../../../src/endpoints/notifications/notifications-service');
const { _fanOutNotifications } = require('../../../src/endpoints/timesheets/auto-ingest-runner');
const knex = require('knex');

const buildDb = ({ rows = [] } = {}) => {
   const store = { notifications: rows };
   const _build = table => {
      const state = { where: {}, isNull: null };
      const builder = {};
      builder.where = (a, op, val) => {
         if (typeof a === 'function') {
            const subState = { ors: [] };
            const sub = {
               whereNull: f => { subState.ors.push({ type: 'isNull', field: f }); return sub; },
               orWhere: (f, opp, vv) => { subState.ors.push({ type: 'gt', field: f, val: vv }); return sub; }
            };
            a(sub);
            state.subQuery = subState;
            return builder;
         }
         if (typeof a === 'object') Object.assign(state.where, a);
         else state.where[a] = val;
         return builder;
      };
      builder.whereNull = f => { state.isNull = f; return builder; };
      builder.orderBy = () => builder;
      builder.limit = () => builder;
      builder.update = updates => {
         const matching = store[table].filter(r => Object.entries(state.where).every(([k, v]) => r[k] === v) && (!state.isNull || r[state.isNull] == null));
         for (const m of matching) Object.assign(m, updates);
         return { returning: () => Promise.resolve(matching.map(m => ({ ...m }))) };
      };
      builder.insert = rows => {
         const arr = Array.isArray(rows) ? rows : [rows];
         arr.forEach((r, i) => store[table].push({ notification_id: store[table].length + 1, created_at: new Date(), read_at: null, ...r }));
         return { returning: () => Promise.resolve(arr.map((r, i) => store[table][store[table].length - arr.length + i])) };
      };
      builder.count = () => {
         const matching = store[table].filter(r =>
            Object.entries(state.where).every(([k, v]) => r[k] === v) &&
            (!state.isNull || r[state.isNull] == null)
         );
         return Promise.resolve([{ count: matching.length }]);
      };
      builder.then = (resolve, reject) => {
         const matching = store[table].filter(r =>
            Object.entries(state.where).every(([k, v]) => r[k] === v) &&
            (!state.isNull || r[state.isNull] == null)
         );
         return Promise.resolve(matching).then(resolve, reject);
      };
      return builder;
   };
   const db = table => _build(table);
   db._store = store;
   return db;
};

describe('notifications-service', () => {
   it('inserts a notification with the provided fields', async () => {
      const db = buildDb();
      const row = await notificationsService.insertNotification(db, {
         accountId: 9001,
         userId: 7,
         type: 'rows_held_for_review',
         title: '12 rows need review',
         body: 'Auto: 38 / Held: 12',
         payload: { autoInserted: 38, held: 12 }
      });
      expect(row.title).to.equal('12 rows need review');
      expect(row.account_id).to.equal(9001);
      expect(row.expires_at).to.equal(null);
      expect(JSON.parse(row.payload)).to.deep.equal({ autoInserted: 38, held: 12 });
   });

   it('rejects insertion with missing fields', async () => {
      const db = buildDb();
      let caught = null;
      try {
         await notificationsService.insertNotification(db, { accountId: 9001 });
      } catch (e) { caught = e; }
      expect(caught).to.be.an('error');
   });

   it('insertForUsers fans out to every recipient', async () => {
      const db = buildDb();
      const inserted = await notificationsService.insertForUsers(db, {
         accountId: 9001,
         userIds: [7, 8, 13],
         type: 'tracker_upload_processed',
         title: 'Done',
         payload: { autoInserted: 50, held: 0 }
      });
      expect(inserted).to.have.lengthOf(3);
      for (const row of inserted) {
         expect(row.expires_at - row.created_at).to.equal(14 * 24 * 60 * 60 * 1000);
      }
      expect(db._store.notifications.map(n => n.user_id).sort((a, b) => a - b)).to.deep.equal([7, 8, 13]);
   });

   it('defaults a single processed notice to 14 days and honors an explicit expiry', async () => {
      const db = buildDb();
      const notice = { accountId: 9001, userId: 7, type: 'tracker_upload_processed', title: 'Done' };
      const before = Date.now();
      const row = await notificationsService.insertNotification(db, notice);
      expect(row.expires_at.getTime() - 14 * 86400000).to.be.within(before, Date.now());
      const expiresAt = new Date('2030-01-01');
      expect((await notificationsService.insertNotification(db, { ...notice, expiresAt })).expires_at).to.equal(expiresAt);
   });

   it('links each recipient only to held entries, and preserves the new-customer payload', async () => {
      const db = knex({ client: 'pg' });
      let recipients;
      db.client.runner = query => ({ run: async () => {
         if (query._method === 'select') return [{ user_id: 8 }];
         recipients = query._single.insert;
         return recipients;
      } });
      const result = { autoInserted: 1, held: 2, totalCostUsd: 0, perEntry: [
         { entryId: 10, decision: 'hold', reason: 'no_matching_job' }, { entryId: 11, decision: 'auto_insert' },
         { entryId: 12, decision: 'hold', reason: 'low_ai_confidence' }, { entryId: 13, decision: 'skip' }
      ] };
      const fanOut = () => _fanOutNotifications(db, { accountId: 9001, userId: 7, result });
      await fanOut();
      expect(recipients.map(r => r.user_id)).to.deep.equal([7, 8]);
      for (const row of recipients) {
         expect(row.type).to.equal('rows_held_for_review');
         expect(JSON.parse(row.payload).heldEntryIds).to.deep.equal([10, 12]);
      }
      result.perEntry[0].reason = 'new_customer_needs_addition';
      await fanOut();
      for (const row of recipients) {
         expect(row.type).to.equal('new_customer_needs_addition');
         expect(JSON.parse(row.payload)).to.deep.equal({ autoInserted: 1, held: 2, totalCostUsd: 0 });
         expect(row.expires_at).to.equal(null);
      }
   });

   for (const method of ['listForUser', 'unreadCount']) {
      it(`${method} marks only this recipient's fully resolved holds read before checking expiry`, async () => {
         const pg = knex({ client: 'pg' });
         const queries = [];
         pg.client.runner = q => ({ run: async () => {
            queries.push(q.toSQL());
            return [{ count: 0 }];
         } });
         // Same query builder inside and outside the transaction; no connection is opened.
         const db = Object.assign(table => pg(table), {
            raw: (...args) => pg.raw(...args),
            transaction: async work => work(db)
         });
         await notificationsService[method](db, 9001, 7, { unreadOnly: true });
         expect(queries).to.have.lengthOf(3);
         const [timeout, settle, read] = queries;
         expect(timeout.sql).to.equal("SET LOCAL lock_timeout = '500ms'");
         const sql = settle.sql.replace(/\s+/g, ' ');
         expect(settle.bindings).to.deep.equal([9001, 7, 'rows_held_for_review']);
         expect(sql).to.include('UPDATE notifications AS n SET read_at = CURRENT_TIMESTAMP');
         expect(sql).to.include('n.account_id = ? AND n.user_id = ? AND n.type = ? AND n.read_at IS NULL AND NOT EXISTS');
         expect(sql).to.include('e.account_id = n.account_id AND NOT COALESCE(e.is_processed, false) AND NOT COALESCE(e.is_deleted, false) AND e.hold_reason IS NOT NULL');
         expect(sql).to.include("WHEN n.payload->'heldEntryIds' IS NULL THEN e.created_at <= n.created_at OR e.created_at IS NULL");
         expect(sql).to.include("ELSE n.payload->'heldEntryIds' @> jsonb_build_array(e.timesheet_entry_id)");
         expect(read.sql).to.include('"expires_at" is null or "expires_at" > ?');
         expect(read.sql).to.include('"read_at" is null');
      });
   }

   // In-memory model of the reconcile WHERE clause. It does not execute the SQL;
   // the query-text test above is what ties the clauses to the service.
   const buildHoldDb = ({ notifications, entries }) => {
      const db = buildDb({ rows: notifications });
      const stillHolds = (n, e) => e.account_id === n.account_id
         && !(e.is_processed ?? false) && !(e.is_deleted ?? false) && e.hold_reason != null
         && (n.payload.heldEntryIds === undefined
            ? e.created_at == null || e.created_at <= n.created_at
            : n.payload.heldEntryIds.includes(e.timesheet_entry_id));
      db.transaction = async work => work({ raw: async (sql, bindings) => {
         if (!bindings) return;
         const [accountId, userId, type] = bindings;
         notifications
            .filter(n => n.account_id === accountId && n.user_id === userId && n.type === type && n.read_at == null)
            .filter(n => !entries.some(e => stillHolds(n, e)))
            .forEach(n => { n.read_at = new Date(); });
      } });
      return db;
   };
   const holdNotice = (overrides = {}) => ({ notification_id: 1, account_id: 9001, user_id: 7,
      type: 'rows_held_for_review', payload: { heldEntryIds: [10, 12] }, read_at: null,
      created_at: new Date('2026-11-01'), ...overrides });
   const heldEntry = (id, overrides = {}) => ({ timesheet_entry_id: id, account_id: 9001, is_processed: false,
      is_deleted: false, hold_reason: 'no_matching_job', created_at: new Date('2026-10-31'), ...overrides });

   it('keeps a notice unread after partial resolution and reads it after complete resolution', async () => {
      const notifications = [holdNotice(), holdNotice({ notification_id: 2, user_id: 8 })];
      const entries = [heldEntry(10), heldEntry(12), heldEntry(99)];
      const db = buildHoldDb({ notifications, entries });
      const count = () => notificationsService.unreadCount(db, 9001, 7);

      expect(await count()).to.equal(1);
      entries[0].is_processed = true;
      expect(await count()).to.equal(1);
      entries[1].is_deleted = true;
      expect(await count()).to.equal(0);
      expect(notifications[0].read_at).to.be.an.instanceOf(Date);
      expect(notifications[1].read_at).to.equal(null);

      // A re-hold keeps the old notice, which stays read.
      entries[0].is_processed = false;
      expect(await count()).to.equal(0);
   });

   it('treats NULL processed and deleted flags as still held', async () => {
      const entries = [heldEntry(10, { is_processed: null, is_deleted: null })];
      const db = buildHoldDb({ notifications: [holdNotice()], entries });
      expect(await notificationsService.unreadCount(db, 9001, 7)).to.equal(1);
      entries[0].hold_reason = null;
      expect(await notificationsService.unreadCount(db, 9001, 7)).to.equal(0);
   });

   it('holds a legacy notice open only for entries that could belong to it', async () => {
      const entries = [heldEntry(10), heldEntry(20, { created_at: new Date('2026-11-02') })];
      const db = buildHoldDb({ notifications: [holdNotice({ payload: {} })], entries });
      expect(await notificationsService.unreadCount(db, 9001, 7)).to.equal(1);
      entries[0].is_processed = true;
      expect(await notificationsService.unreadCount(db, 9001, 7)).to.equal(0);
   });

   for (const [method, expected] of [['listForUser', [{ notification_id: 1 }]], ['unreadCount', 1]]) {
      for (const failingStep of ['SET LOCAL', 'UPDATE']) {
         it(`${method} logs a failed ${failingStep} and still reads`, async () => {
            const db = buildDb({ rows: [{ notification_id: 1, account_id: 9001, user_id: 7, read_at: null }] });
            db.transaction = async work => work({ raw: async sql => {
               if (sql.trim().startsWith(failingStep)) throw new Error('canceling statement due to lock timeout');
            } });
            const original = console.error;
            const logged = [];
            console.error = (...args) => logged.push(args.join(' '));
            let result;
            try {
               result = await notificationsService[method](db, 9001, 7);
            } finally {
               console.error = original;
            }
            if (method === 'unreadCount') expect(result).to.equal(expected);
            else expect(result.map(r => r.notification_id)).to.deep.equal(expected.map(r => r.notification_id));
            expect(logged).to.deep.equal(['[notifications] held-notice reconcile failed: canceling statement due to lock timeout']);
         });
      }
   }

   it('insertForUsers is a no-op for empty list', async () => {
      const db = buildDb();
      const result = await notificationsService.insertForUsers(db, { accountId: 9001, userIds: [], type: 't', title: 't' });
      expect(result).to.deep.equal([]);
   });

   it('serializes payload as JSON when given an object', async () => {
      const db = buildDb();
      await notificationsService.insertNotification(db, {
         accountId: 9001,
         userId: 7,
         type: 't',
         title: 't',
         payload: { foo: 'bar', n: 42 }
      });
      const stored = db._store.notifications[0].payload;
      expect(typeof stored).to.equal('string');
      expect(JSON.parse(stored)).to.deep.equal({ foo: 'bar', n: 42 });
   });
});
