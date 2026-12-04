'use strict';

const fs = require('fs');
const path = require('path');
const assertPlainSql = require('../../scripts/plain-sql');
const harness = require('./helpers/pgHarness');

describe('070 set-based audit verification', () => {
   it('satisfies the plain SQL migration contract', () => {
      const file = '070.audit_verify_fast.sql';
      assertPlainSql(fs.readFileSync(path.join(__dirname, '../../migrations', file), 'utf8'), file);
   });

   // Run on the migrated clean-room fixture. All test rows and tampering roll back.
   describe('against ds2_verify_audit', () => {
      const account = -70;
      let db, trx, events;
      const scoped = table => trx(table).where({ account_id: account });
      const event = index => scoped('audit_events').where({ event_id: events[index].event_id });
      async function compare(expected) {
         const { rows: [result] } = await trx.raw(
            'SELECT ds2_verify_audit(?) AS legacy, ds2_verify_audit_setbased(?) AS fast', [account, account]);
         expect(result.fast).to.deep.equal(result.legacy);
         expect(result.fast).to.include(expected);
      }

      before(() => { db = harness.knexFor('ds2_mig_test_070'); });
      after(() => db.destroy());
      beforeEach(async () => {
         trx = await db.transaction();
         await trx.raw("SET LOCAL timezone='America/Phoenix'");
         await trx.raw("SET LOCAL datestyle='German, DMY'");
         await compare({ valid: true, checked_events: 0, event_id: null, hash: '0'.repeat(64) });
         await trx('audit_actions').insert(['one','two','three'].map(action => ({ account_id: account, action })));
         events = await scoped('audit_events').select('event_id','event_hash').orderBy('event_id');
         expect(events).to.have.length(3);
         await trx.raw('SET LOCAL session_replication_role = replica');
      });
      afterEach(async () => { if (trx) await trx.rollback(); });

      it('matches every result field on a valid chain', () =>
         compare({ valid: true, checked_events: 3, event_id: Number(events[2].event_id), hash: events[2].event_hash }));

      it('reports the earliest changed event and the count preceding it', async () => {
         await scoped('audit_events').whereIn('event_id', events.slice(1).map(e => e.event_id)).update({ reason: 'edited' });
         await compare({ valid: false, checked_events: 1, failed_event_id: Number(events[1].event_id) });
      });

      it('detects a deleted interior event at its successor', async () => {
         await event(1).del();
         await compare({ valid: false, checked_events: 1, failed_event_id: Number(events[2].event_id) });
      });

      it('detects a reordered link even when the changed event hashes to itself', async () => {
         await event(2).update({ previous_hash: events[0].event_hash });
         await event(2).update({ event_hash: trx.raw('ds2_audit_hash(audit_events)') });
         await compare({ valid: false, checked_events: 2, failed_event_id: Number(events[2].event_id) });
      });

      it('retains the surviving tail and count when the head disagrees', async () => {
         await event(2).del();
         await compare({ valid: false, checked_events: 2, event_id: Number(events[1].event_id), hash: events[1].event_hash });
         await scoped('audit_events').del();
         await compare({ valid: false, checked_events: 0, event_id: null, hash: '0'.repeat(64) });
      });
   });
});
