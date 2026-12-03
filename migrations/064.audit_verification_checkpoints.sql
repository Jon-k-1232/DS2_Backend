-- Incremental audit chain verification. ds2_verify_audit (026) re-hashes an account's whole
-- chain on every call: 270,591 events took about 14 s on RDS, and the Audit record tab waited
-- for it on every open. This file adds append-only verification checkpoints and two functions
-- that write them:
--   ds2_verify_audit_full_checkpoint(aid)  the unchanged full check; a valid result is checkpointed
--   ds2_verify_audit_incremental(aid)      re-hashes the newest checkpoint's anchor event, then
--                                          only the events after it, then compares the chain head
-- ds2_verify_audit itself is NOT changed (STABLE, no writes), so read-only callers keep working.
-- Checkpoints are verification metadata, not business data: they are not audit-captured
-- (audit_events stays the business chain), but they are append-only like the evidence tables.
-- A checkpoint is written only when the transaction can write. In a READ ONLY transaction (the
-- Audit record snapshots) both functions still verify and simply skip the insert.
-- Plain SQL, idempotent (IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS). No backfill:
-- the first verification of each account after this file writes its first checkpoint.
-- Apply by hand after 063:
--   psql -X -1 -v ON_ERROR_STOP=1 -f migrations/064.audit_verification_checkpoints.sql
CREATE TABLE IF NOT EXISTS audit_verification_checkpoints (
 account_id integer NOT NULL,
 event_id bigint NOT NULL,
 event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'),
 event_count bigint NOT NULL CHECK (event_count > 0),
 mode text NOT NULL CHECK (mode IN ('full','incremental')),
 verified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (account_id,event_id)
);
DROP TRIGGER IF EXISTS ds2_audit_immutable ON audit_verification_checkpoints;
CREATE TRIGGER ds2_audit_immutable BEFORE UPDATE OR DELETE ON audit_verification_checkpoints FOR EACH ROW EXECUTE FUNCTION ds2_audit_immutable();
DROP TRIGGER IF EXISTS ds2_audit_no_truncate ON audit_verification_checkpoints;
CREATE TRIGGER ds2_audit_no_truncate BEFORE TRUNCATE ON audit_verification_checkpoints FOR EACH STATEMENT EXECUTE FUNCTION ds2_audit_immutable();
REVOKE UPDATE,DELETE,TRUNCATE ON audit_verification_checkpoints FROM PUBLIC;

-- The read part of the incremental check. STABLE, so every query in it uses one snapshot even
-- under READ COMMITTED: the checkpoint, the events after it and the chain head can never come
-- from different moments (a VOLATILE body would take a new snapshot per statement, and a
-- posting committed between the event loop and the head read would look like tampering).
-- Returns NULL when the account has no checkpoint yet.
CREATE OR REPLACE FUNCTION ds2_verify_audit_since_checkpoint(aid integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=public,pg_temp AS $$
DECLARE cp audit_verification_checkpoints; anchor audit_events; e audit_events; h audit_chain_heads;
 previous text; n bigint; fresh bigint:=0; last_id bigint;
BEGIN
 SELECT * INTO cp FROM audit_verification_checkpoints WHERE account_id=aid ORDER BY event_id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN NULL; END IF;
 -- The anchor must still exist, still carry the checkpointed hash, and still hash to it.
 SELECT * INTO anchor FROM audit_events WHERE account_id=aid AND event_id=cp.event_id;
 IF NOT FOUND OR anchor.event_hash IS DISTINCT FROM cp.event_hash OR ds2_audit_hash(anchor) IS DISTINCT FROM cp.event_hash THEN
   RETURN jsonb_build_object('valid',false,'failed_event_id',cp.event_id,'reason','checkpoint_anchor','checked_events',cp.event_count,
     'mode','incremental','checkpoint_event_id',cp.event_id,'checkpoint_verified_at',cp.verified_at);
 END IF;
 previous:=cp.event_hash; n:=cp.event_count; last_id:=cp.event_id;
 FOR e IN SELECT * FROM audit_events WHERE account_id=aid AND event_id>cp.event_id ORDER BY event_id LOOP
   IF e.previous_hash<>previous OR e.event_hash<>ds2_audit_hash(e) THEN
     RETURN jsonb_build_object('valid',false,'failed_event_id',e.event_id,'checked_events',n,'new_events_checked',fresh,
       'mode','incremental','checkpoint_event_id',cp.event_id,'checkpoint_verified_at',cp.verified_at);
   END IF;
   previous:=e.event_hash; n:=n+1; fresh:=fresh+1; last_id:=e.event_id;
 END LOOP;
 -- Same head rule as ds2_verify_audit, with n counted from the checkpoint's verified count. It
 -- catches a removed tail and events appended without moving the head. Edits or removals BELOW
 -- the checkpoint (other than its anchor) are left to the full check: Verify, printing, nightly.
 SELECT * INTO h FROM audit_chain_heads WHERE account_id=aid;
 RETURN jsonb_build_object('valid',COALESCE(h.account_id IS NOT NULL AND h.event_count=n AND h.event_id=last_id AND h.event_hash=previous,false),
   'checked_events',n,'new_events_checked',fresh,'event_id',last_id,'hash',previous,
   'mode','incremental','checkpoint_event_id',cp.event_id,'checkpoint_verified_at',cp.verified_at);
END $$;

CREATE OR REPLACE FUNCTION ds2_verify_audit_full_checkpoint(aid integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp AS $$
DECLARE r jsonb;
BEGIN
 r:=ds2_verify_audit(aid);
 IF (r->>'valid')::boolean AND (r->>'checked_events')::bigint>0 AND current_setting('transaction_read_only')<>'on' THEN
   -- Concurrent verifiers never wait for each other: whoever holds the account's checkpoint lock
   -- writes, the others skip. A REPEATABLE READ caller whose snapshot predates a committed
   -- identical checkpoint gets a serialization failure from ON CONFLICT; the row exists, so skip.
   IF pg_try_advisory_xact_lock(260064,aid) THEN
     BEGIN
       INSERT INTO audit_verification_checkpoints(account_id,event_id,event_hash,event_count,mode)
       VALUES(aid,(r->>'event_id')::bigint,r->>'hash',(r->>'checked_events')::bigint,'full')
       ON CONFLICT DO NOTHING;
     EXCEPTION WHEN serialization_failure OR unique_violation THEN NULL;
     END;
   END IF;
 END IF;
 RETURN r||jsonb_build_object('mode','full');
END $$;

CREATE OR REPLACE FUNCTION ds2_verify_audit_incremental(aid integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp AS $$
DECLARE r jsonb;
BEGIN
 r:=ds2_verify_audit_since_checkpoint(aid);
 -- No checkpoint yet: exactly the full check, checkpointed when valid.
 IF r IS NULL THEN RETURN ds2_verify_audit_full_checkpoint(aid); END IF;
 IF (r->>'valid')::boolean AND (r->>'event_id')::bigint>(r->>'checkpoint_event_id')::bigint AND current_setting('transaction_read_only')<>'on' THEN
   IF pg_try_advisory_xact_lock(260064,aid) THEN
     BEGIN
       INSERT INTO audit_verification_checkpoints(account_id,event_id,event_hash,event_count,mode)
       VALUES(aid,(r->>'event_id')::bigint,r->>'hash',(r->>'checked_events')::bigint,'incremental')
       ON CONFLICT DO NOTHING;
     EXCEPTION WHEN serialization_failure OR unique_violation THEN NULL;
     END;
   END IF;
 END IF;
 RETURN r;
END $$;
