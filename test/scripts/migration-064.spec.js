'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const assertPlainSql = require('../../scripts/plain-sql');

const filename = '064.audit_verification_checkpoints.sql';
const sql = fs.readFileSync(path.join(__dirname, '../../migrations', filename), 'utf8');
const executable = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
const containsSql = fragment => assert(executable.includes(fragment.trim().replace(/\s+/g, ' ')), 'Missing SQL: ' + fragment.trim());
const body = name => {
   const start = executable.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
   assert(start >= 0, 'Missing function ' + name);
   return executable.slice(start, executable.indexOf('END $$;', start) + 7);
};

// The database behavior (checkpoints, tamper detection, append-only guard, concurrency) is in
// test/integration/audit-verification-checkpoints.integration.spec.js.
describe('064 audit verification checkpoints', () => {
   it('satisfies the migration runner plain SQL contract and is rerunnable', () => {
      assertPlainSql(sql, filename);
      containsSql('CREATE TABLE IF NOT EXISTS audit_verification_checkpoints (');
      assert.strictEqual((executable.match(/CREATE TRIGGER/g) || []).length, (executable.match(/DROP TRIGGER IF EXISTS/g) || []).length);
      assert(!/\bCREATE (TABLE|INDEX) (?!IF NOT EXISTS)/.test(executable), 'every CREATE TABLE/INDEX is IF NOT EXISTS');
      assert(!/CREATE FUNCTION/.test(executable.replace(/CREATE OR REPLACE FUNCTION/g, '')), 'every function is CREATE OR REPLACE');
   });

   it('creates the checkpoint table with the designed columns and key', () => {
      containsSql("account_id integer NOT NULL, event_id bigint NOT NULL, event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'), event_count bigint NOT NULL CHECK (event_count > 0), mode text NOT NULL CHECK (mode IN ('full','incremental')), verified_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (account_id,event_id)");
   });

   it('makes checkpoints append-only like the 026 evidence tables, without audit capture', () => {
      containsSql('CREATE TRIGGER ds2_audit_immutable BEFORE UPDATE OR DELETE ON audit_verification_checkpoints FOR EACH ROW EXECUTE FUNCTION ds2_audit_immutable();');
      containsSql('CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON audit_verification_checkpoints FOR EACH STATEMENT EXECUTE FUNCTION ds2_audit_immutable();');
      containsSql('REVOKE UPDATE,DELETE,TRUNCATE ON audit_verification_checkpoints FROM PUBLIC;');
      assert(!/ds2_capture_audit/.test(executable), 'checkpoints are not business data and are not audit-captured');
   });

   it('leaves ds2_verify_audit (026) unchanged and adds the three functions with the right volatility', () => {
      assert(!/FUNCTION ds2_verify_audit\(/.test(executable), 'ds2_verify_audit is not redefined');
      assert(/LANGUAGE plpgsql STABLE SET search_path=public,pg_temp/.test(body('ds2_verify_audit_since_checkpoint')));
      assert(/LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp/.test(body('ds2_verify_audit_full_checkpoint')));
      assert(/LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp/.test(body('ds2_verify_audit_incremental')));
      assert(!/INSERT|UPDATE|DELETE/.test(body('ds2_verify_audit_since_checkpoint')), 'the STABLE reader never writes');
      assert(!/SECURITY DEFINER/.test(executable), 'the functions run with the caller\'s privileges');
   });

   it('full checkpoint: the unchanged full check, then a full checkpoint only when valid, non-empty and writable', () => {
      const full = body('ds2_verify_audit_full_checkpoint');
      assert(full.includes('r:=ds2_verify_audit(aid);'));
      assert(full.includes("IF (r->>'valid')::boolean AND (r->>'checked_events')::bigint>0 AND current_setting('transaction_read_only')<>'on' THEN"));
      assert(full.includes("VALUES(aid,(r->>'event_id')::bigint,r->>'hash',(r->>'checked_events')::bigint,'full') ON CONFLICT DO NOTHING;"));
      assert(full.includes("RETURN r||jsonb_build_object('mode','full');"));
   });

   it('incremental: no checkpoint means the full path; otherwise anchor, events after it, then the head', () => {
      const inc = body('ds2_verify_audit_incremental');
      assert(inc.includes('IF r IS NULL THEN RETURN ds2_verify_audit_full_checkpoint(aid); END IF;'));
      assert(inc.includes("(r->>'event_id')::bigint>(r->>'checkpoint_event_id')::bigint"));
      assert(inc.includes("'incremental') ON CONFLICT DO NOTHING;"));
      const reader = body('ds2_verify_audit_since_checkpoint');
      assert(reader.includes('ORDER BY event_id DESC LIMIT 1;'));
      assert(reader.includes('IF NOT FOUND OR anchor.event_hash IS DISTINCT FROM cp.event_hash OR ds2_audit_hash(anchor) IS DISTINCT FROM cp.event_hash THEN'));
      assert(reader.includes("'reason','checkpoint_anchor','checked_events',cp.event_count"));
      assert(reader.includes('FOR e IN SELECT * FROM audit_events WHERE account_id=aid AND event_id>cp.event_id ORDER BY event_id LOOP'));
      assert(reader.includes('IF e.previous_hash<>previous OR e.event_hash<>ds2_audit_hash(e) THEN'));
      assert(reader.includes('h.event_count=n AND h.event_id=last_id AND h.event_hash=previous'));
      for (const key of ['valid', 'checked_events', 'new_events_checked', 'event_id', 'hash', 'mode', 'checkpoint_event_id', 'checkpoint_verified_at']) {
         assert(reader.includes(`'${key}'`), 'result key ' + key);
      }
   });

   it('concurrent verifiers never wait or fail on the checkpoint insert', () => {
      for (const name of ['ds2_verify_audit_full_checkpoint', 'ds2_verify_audit_incremental']) {
         const fn = body(name);
         assert(fn.includes('IF pg_try_advisory_xact_lock(260064,aid) THEN'), name);
         assert(fn.includes('EXCEPTION WHEN serialization_failure OR unique_violation THEN NULL;'), name);
      }
   });
});
