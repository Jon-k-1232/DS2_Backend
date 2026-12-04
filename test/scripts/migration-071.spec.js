'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const assertPlainSql = require('../../scripts/plain-sql');

describe('071 full-chain audit verification', () => {
   it('satisfies the plain SQL migration contract', () => {
      const file = '071.audit_verify_setbased_speed.sql';
      assertPlainSql(fs.readFileSync(path.join(__dirname, '../../migrations', file), 'utf8'), file);
   });

   // Uses the migrated clean-room fixture, with trigger-written hashes from 026.
   describe('against ds2_verify_audit', () => {
      const account = -71;
      let db, trx, events;
      const scoped = table => trx(table).where({ account_id: account });
      const event = i => scoped('audit_events').where({ event_id: events[i].event_id });

      async function compare(expected) {
         const { rows: [result] } = await trx.raw(
            'SELECT public.ds2_verify_audit(?) AS legacy, public.ds2_verify_audit_setbased(?) AS fast',
            [account, account]);
         assert.deepEqual(result.fast, result.legacy);
         assert.deepEqual(result.fast, expected);
      }

      before(() => { db = require('./helpers/pgHarness').knexFor('ds2_mig_test_071'); });
      after(() => db.destroy());
      beforeEach(async () => {
         trx = await db.transaction();
         await trx.raw("SET LOCAL timezone='America/Phoenix'");
         await trx.raw("SET LOCAL datestyle='German, DMY'");
         const actions = ['quote " slash \\ tab\t newline\n', 'café ☃', 'null', ''].map((action, i) => ({
            account_id: account, customer_id: i || null, action,
            detail: trx.raw(`'{"z":[null,false,{"x":1.2300}],"a":"null"}'::jsonb`)
         }));
         await trx('audit_actions').insert(actions);
         events = await scoped('audit_events').select('event_id', 'event_hash').orderBy('event_id');
         assert.equal(events.length, actions.length);
         await trx.raw('SET LOCAL session_replication_role = replica');
      });
      afterEach(async () => { if (trx) await trx.rollback(); });

      it('matches the writer for escaped text, nested JSONB, SQL NULLs and timestamps', async () => {
         await compare({ valid: true, checked_events: 4, event_id: Number(events[3].event_id), hash: events[3].event_hash });
         await event(2).update({ changes: trx.raw(`'null'::jsonb`) });
         await compare({ valid: false, checked_events: 2, failed_event_id: Number(events[2].event_id) });
      });

      it('returns the earliest failure across the independent link and digest checks', async () => {
         await event(1).update({ previous_hash: events[3].event_hash });
         // A self-consistent digest with a false predecessor must still fail.
         await event(1).update({ event_hash: trx.raw('public.ds2_audit_hash(audit_events)') });
         await event(3).update({ reason: 'later digest mismatch' });
         await compare({ valid: false, checked_events: 1, failed_event_id: Number(events[1].event_id) });

         await event(0).update({ reason: 'earlier digest mismatch' });
         await compare({ valid: false, checked_events: 0, failed_event_id: Number(events[0].event_id) });
      });

      it('compares the observed tail and count with the head even for an empty chain', async () => {
         await event(3).del();
         await compare({ valid: false, checked_events: 3, event_id: Number(events[2].event_id), hash: events[2].event_hash });
         await scoped('audit_events').del();
         const empty = { checked_events: 0, event_id: null, hash: '0'.repeat(64) };
         await compare({ valid: false, ...empty });
         await scoped('audit_chain_heads').del();
         await compare({ valid: true, ...empty });
      });
   });
});
