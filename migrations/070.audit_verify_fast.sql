-- 068 already indexes (account_id, transaction_id).
CREATE INDEX IF NOT EXISTS audit_events_account_entity_event_idx
   ON public.audit_events (account_id, entity, event_id);

ALTER FUNCTION public.ds2_audit_hash(public.audit_events) PARALLEL SAFE;

CREATE OR REPLACE FUNCTION public.ds2_verify_audit_setbased(aid integer) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE SET search_path=public,pg_temp
SET timezone='UTC' SET datestyle='ISO, YMD' AS $$
   WITH hashed AS (
      -- Same canonical bytes as ds2_audit_hash, with its settings applied once per scan.
      -- Project just the link fields and digest comparison into the ordered window.
      SELECT e.event_id, e.event_hash, e.previous_hash,
             e.event_hash <> encode(sha256(convert_to((to_jsonb(e)-'event_hash')::text,'UTF8')),'hex') AS hash_mismatch
      FROM audit_events e
      WHERE e.account_id = aid
      ORDER BY e.event_id
   ), ordered AS (
      SELECT event_id, event_hash, row_number() OVER chain AS position,
             lead(event_id) OVER chain AS next_id,
             hash_mismatch OR previous_hash <> lag(event_hash, 1, repeat('0',64)) OVER chain AS broken
      FROM hashed
      WINDOW chain AS (ORDER BY event_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
   ), boundary AS (
      SELECT * FROM ordered WHERE broken OR next_id IS NULL ORDER BY event_id LIMIT 1
   )
   SELECT CASE WHEN b.broken THEN
      jsonb_build_object('valid',false,'failed_event_id',b.event_id,'checked_events',b.position-1)
   ELSE
      jsonb_build_object(
         'valid', CASE WHEN b.event_id IS NULL THEN h.account_id IS NULL
                       ELSE h.account_id IS NOT NULL AND h.event_count=b.position
                            AND h.event_id=b.event_id AND h.event_hash=b.event_hash END,
         'checked_events',coalesce(b.position,0),'event_id',b.event_id,'hash',coalesce(b.event_hash,repeat('0',64)))
   END
   FROM (VALUES (aid)) AS account(id)
   LEFT JOIN boundary b ON true
   LEFT JOIN audit_chain_heads h ON h.account_id=account.id
$$;
