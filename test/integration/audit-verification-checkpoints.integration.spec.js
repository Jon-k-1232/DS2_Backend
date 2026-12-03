'use strict';
// Migration 064: ds2_verify_audit_incremental / ds2_verify_audit_full_checkpoint and the
// append-only audit_verification_checkpoints table, against a real database.
//
// Run against a SCRATCH database that already has migrations through 064 applied:
//   DS2_ENV_FILE=.env.local npm test -- test/integration/audit-verification-checkpoints.integration.spec.js --exit --timeout 180000
// Uses the fixture account (9001), which must start with a valid audit chain. Most cases run
// inside one transaction that is always rolled back. The read-only and concurrency cases
// must commit: they add a few `audit_actions` rows (each one audit event) and checkpoints for
// account 9001, which are append-only and stay.
const { expect } = require('chai');
const { requireDb, closeDb, TEST_ACCOUNT_ID } = require('./_setup');

const A = TEST_ACCOUNT_ID;
const ROLLBACK = new Error('rollback test transaction');

describe('064 audit verification checkpoints (SQL functions)', function () {
   this.timeout(180000);
   let db;

   before(async function () {
      db = await requireDb.call(this);
      if (!db) return;
      const { rows: [installed] } = await db.raw("SELECT to_regprocedure('ds2_verify_audit_incremental(integer)') AS f, to_regclass('audit_verification_checkpoints') AS t");
      if (!installed.f || !installed.t) throw new Error('Apply migrations/064.audit_verification_checkpoints.sql to this scratch database first.');
      const { rows: [start] } = await db.raw('SELECT ds2_verify_audit(?::integer) AS v', [A]);
      if (!start.v.valid) throw new Error(`Account ${A} must start with a valid audit chain: ${JSON.stringify(start.v)}`);
   });
   after(() => closeDb());

   // One transaction per case, always rolled back.
   const isolated = fn => db.transaction(async trx => { await fn(trx); throw ROLLBACK; }).catch(e => { if (e !== ROLLBACK) throw e; });
   const call = async (handle, name) => (await handle.raw(`SELECT ${name}(?::integer) AS v`, [A])).rows[0].v;
   const incremental = handle => call(handle, 'ds2_verify_audit_incremental');
   const fullCheckpoint = handle => call(handle, 'ds2_verify_audit_full_checkpoint');
   const checkpoints = handle => handle('audit_verification_checkpoints').where({ account_id: A }).orderBy('event_id');
   const head = handle => handle('audit_chain_heads').where({ account_id: A }).first();
   // Privileged tampering, as other fixtures do (test/integration/_sent-fixture.js,
   // _setup.js cleanupTestData): the replica role skips the immutability triggers for this
   // transaction only; 'origin' restores capture and guards before the code under test runs.
   const asReplica = async (trx, fn) => {
      await trx.raw('SET LOCAL session_replication_role = replica');
      const result = await fn();
      await trx.raw('SET LOCAL session_replication_role = origin');
      return result;
   };
   // Start the case with no checkpoint for the account (inside the rolled-back transaction).
   const clearCheckpoints = trx => asReplica(trx, () => trx('audit_verification_checkpoints').where({ account_id: A }).del());
   // Each audit_actions row is one captured audit event for the account.
   const addEvents = async (handle, n) => { for (let i = 0; i < n; i++) await handle('audit_actions').insert({ account_id: A, action: 'checkpoint_spec', detail: { i } }); };
   const newest = (trx, n) => trx('audit_events').where({ account_id: A }).orderBy('event_id', 'desc').limit(n);
   const refusedCode = async (trx, fn) => {
      await trx.raw('SAVEPOINT checkpoint_guard');
      let error;
      try { await fn(); } catch (e) { error = e; }
      await trx.raw('ROLLBACK TO SAVEPOINT checkpoint_guard');
      return error && error.code;
   };

   it('first call (no checkpoint) runs the full check and records a full checkpoint at the head', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      const h = await head(trx);
      const r = await incremental(trx);
      expect(r).to.include({ valid: true, mode: 'full' });
      expect(String(r.event_id)).to.equal(String(h.event_id));
      expect(r.hash).to.equal(h.event_hash);
      expect(Number(r.checked_events)).to.equal(Number(h.event_count));
      const rows = await checkpoints(trx);
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ mode: 'full', event_hash: h.event_hash });
      expect(String(rows[0].event_id)).to.equal(String(h.event_id));
      expect(Number(rows[0].event_count)).to.equal(Number(h.event_count));
      // A checkpoint is not business data: writing it adds no audit event.
      expect(await head(trx)).to.deep.equal(h);
   }));

   it('ds2_verify_audit_full_checkpoint returns the unchanged full result plus mode; ds2_verify_audit stays STABLE and writes nothing', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      const plain = await call(trx, 'ds2_verify_audit');
      expect(await checkpoints(trx)).to.have.length(0);
      const full = await fullCheckpoint(trx);
      expect(full).to.deep.equal({ ...plain, mode: 'full' });
      expect(await checkpoints(trx)).to.have.length(1);
      // Same anchor again: ON CONFLICT DO NOTHING, no error, no second row.
      expect(await fullCheckpoint(trx)).to.deep.equal(full);
      expect(await checkpoints(trx)).to.have.length(1);
      const { rows } = await trx.raw("SELECT proname, provolatile FROM pg_proc WHERE oid IN ('ds2_verify_audit(integer)'::regprocedure, 'ds2_verify_audit_incremental(integer)'::regprocedure, 'ds2_verify_audit_full_checkpoint(integer)'::regprocedure) ORDER BY proname");
      expect(rows.map(r => [r.proname, r.provolatile])).to.deep.equal([['ds2_verify_audit', 's'], ['ds2_verify_audit_full_checkpoint', 'v'], ['ds2_verify_audit_incremental', 'v']]);
   }));

   it('a later call with N new events re-hashes only those N, then records an incremental checkpoint', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      const base = await fullCheckpoint(trx);
      expect(base.valid).to.equal(true);
      await addEvents(trx, 3);
      const h = await head(trx);
      const r = await incremental(trx);
      expect(r).to.include({ valid: true, mode: 'incremental', new_events_checked: 3, checked_events: base.checked_events + 3 });
      expect(String(r.checkpoint_event_id)).to.equal(String(base.event_id));
      expect(r.checkpoint_verified_at).to.be.a('string');
      expect(String(r.event_id)).to.equal(String(h.event_id));
      expect(r.hash).to.equal(h.event_hash);
      const rows = await checkpoints(trx);
      expect(rows.map(c => c.mode)).to.deep.equal(['full', 'incremental']);
      expect(String(rows[1].event_id)).to.equal(String(h.event_id));
      expect(Number(rows[1].event_count)).to.equal(Number(h.event_count));
      // Nothing new: zero events re-hashed, the anchor is the last checkpoint, no new row.
      const again = await incremental(trx);
      expect(again).to.include({ valid: true, mode: 'incremental', new_events_checked: 0, checked_events: r.checked_events });
      expect(String(again.checkpoint_event_id)).to.equal(String(r.event_id));
      expect(String(again.event_id)).to.equal(String(r.event_id));
      expect(await checkpoints(trx)).to.have.length(2);
   }));

   it('detects an edited event after the checkpoint and records no checkpoint', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      const base = await fullCheckpoint(trx);
      await addEvents(trx, 3);
      const [, middle] = await newest(trx, 3); // the second of the three new events
      await asReplica(trx, () => trx('audit_events').where({ account_id: A, event_id: middle.event_id }).update({ actor_name: 'tampered' }));
      const r = await incremental(trx);
      expect(r).to.include({ valid: false, mode: 'incremental', new_events_checked: 1, checked_events: base.checked_events + 1 });
      expect(String(r.failed_event_id)).to.equal(String(middle.event_id));
      expect(await checkpoints(trx)).to.have.length(1);
      expect((await fullCheckpoint(trx)).valid).to.equal(false);
   }));

   it('detects a broken link after the checkpoint (an event whose previous_hash was rewritten, rehashed to match itself)', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      await fullCheckpoint(trx);
      await addEvents(trx, 2);
      const [last] = await newest(trx, 1);
      await asReplica(trx, () => trx.raw("UPDATE audit_events SET previous_hash=repeat('f',64) WHERE account_id=? AND event_id=?", [A, last.event_id])
         .then(() => trx.raw('UPDATE audit_events e SET event_hash=ds2_audit_hash(e) WHERE account_id=? AND event_id=?', [A, last.event_id])));
      const r = await incremental(trx);
      expect(r).to.include({ valid: false, mode: 'incremental' });
      expect(String(r.failed_event_id)).to.equal(String(last.event_id));
   }));

   it('detects a tampered checkpoint anchor: edited content, a self-consistent rehash, and a deleted anchor', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      const cp = await fullCheckpoint(trx);
      await addEvents(trx, 2);
      const expectAnchorFailure = async () => {
         const r = await incremental(trx);
         expect(r).to.include({ valid: false, reason: 'checkpoint_anchor', checked_events: cp.checked_events, mode: 'incremental' });
         expect(String(r.failed_event_id)).to.equal(String(cp.event_id));
         expect(String(r.checkpoint_event_id)).to.equal(String(cp.event_id));
      };
      await asReplica(trx, () => trx('audit_events').where({ account_id: A, event_id: cp.event_id }).update({ actor_name: 'tampered' }));
      await expectAnchorFailure();
      await asReplica(trx, () => trx.raw('UPDATE audit_events e SET event_hash=ds2_audit_hash(e) WHERE account_id=? AND event_id=?', [A, cp.event_id]));
      await expectAnchorFailure();
      await asReplica(trx, () => trx('audit_events').where({ account_id: A, event_id: cp.event_id }).del());
      await expectAnchorFailure();
      expect(await checkpoints(trx)).to.have.length(1);
   }));

   it('detects a chain head mismatch, with and without new events', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      await fullCheckpoint(trx);
      await asReplica(trx, () => trx('audit_chain_heads').where({ account_id: A }).update({ event_count: trx.raw('event_count + 1') }));
      const still = await incremental(trx);
      expect(still).to.include({ valid: false, mode: 'incremental', new_events_checked: 0 });
      expect(still).not.to.have.property('failed_event_id');
      await asReplica(trx, () => trx('audit_chain_heads').where({ account_id: A }).update({ event_count: trx.raw('event_count - 1') }));
      await addEvents(trx, 2);
      // A removed tail: the newest event disappears but the head still names it.
      const [last] = await newest(trx, 1);
      await asReplica(trx, () => trx('audit_events').where({ account_id: A, event_id: last.event_id }).del());
      const tail = await incremental(trx);
      expect(tail).to.include({ valid: false, mode: 'incremental', new_events_checked: 1 });
      expect(tail).not.to.have.property('failed_event_id');
      expect(await checkpoints(trx)).to.have.length(1);
   }));

   it('checkpoints are append-only: UPDATE, DELETE and TRUNCATE are refused (P0409), INSERT is allowed', () => isolated(async trx => {
      await clearCheckpoints(trx);
      await addEvents(trx, 1);
      const cp = await fullCheckpoint(trx);
      const row = trx('audit_verification_checkpoints').where({ account_id: A, event_id: cp.event_id });
      expect(await refusedCode(trx, () => row.clone().update({ event_hash: 'f'.repeat(64) }))).to.equal('P0409');
      expect(await refusedCode(trx, () => row.clone().update({ mode: 'incremental' }))).to.equal('P0409');
      expect(await refusedCode(trx, () => row.clone().del())).to.equal('P0409');
      expect(await refusedCode(trx, () => trx.raw('TRUNCATE audit_verification_checkpoints'))).to.equal('P0409');
      expect(await checkpoints(trx)).to.have.length(1);
      // Not part of the audited business data: no capture trigger on the table.
      const { rows } = await trx.raw("SELECT tgname FROM pg_trigger WHERE tgrelid='audit_verification_checkpoints'::regclass AND NOT tgisinternal ORDER BY tgname");
      expect(rows.map(r => r.tgname)).to.deep.equal(['ds2_audit_immutable', 'ds2_audit_no_truncate']);
   }));

   it('in a READ ONLY transaction both functions verify and write no checkpoint', async () => {
      await addEvents(db, 1); // committed: the head is now past every committed checkpoint
      const before = await checkpoints(db);
      const results = await db.transaction(async trx => {
         await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         return [await incremental(trx), await fullCheckpoint(trx)];
      });
      expect(results.map(r => r.valid)).to.deep.equal([true, true]);
      expect(results[1].mode).to.equal('full');
      expect(await checkpoints(db)).to.deep.equal(before);
   });

   it('concurrent calls do not error and leave exactly one checkpoint at the head', async () => {
      await addEvents(db, 1); // committed, so every caller wants to write the same new checkpoint
      const run = () => db.transaction(async trx => { await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); return incremental(trx); });
      const results = await Promise.all([run(), run(), run()]);
      expect(results.map(r => r.valid)).to.deep.equal([true, true, true]);
      const h = await head(db);
      expect(results.every(r => String(r.event_id) === String(h.event_id))).to.equal(true);
      expect(await db('audit_verification_checkpoints').where({ account_id: A, event_id: h.event_id })).to.have.length(1);
   });

   it('a REPEATABLE READ caller whose snapshot predates an identical committed checkpoint does not error', async () => {
      await addEvents(db, 1);
      const { first, late } = await db.transaction(async trx => {
         await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
         await trx.raw('SELECT 1'); // the snapshot is taken here, before the other checkpoint commits
         const committed = await incremental(db); // separate autocommit statement on another connection
         return { first: committed, late: await incremental(trx) }; // its insert meets an invisible committed row
      });
      expect(first.valid).to.equal(true);
      expect(late.valid).to.equal(true);
      expect(String(late.event_id)).to.equal(String(first.event_id));
      expect(await db('audit_verification_checkpoints').where({ account_id: A, event_id: first.event_id })).to.have.length(1);
   });
});
