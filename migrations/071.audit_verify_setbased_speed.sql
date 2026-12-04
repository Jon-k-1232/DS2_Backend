-- 026's audit_account_chain already orders an account by event_id. Include the
-- two link values here so the second pass can use an index-only scan.
CREATE INDEX IF NOT EXISTS audit_events_verify_links_idx
   ON public.audit_events (account_id, event_id) INCLUDE (previous_hash, event_hash);

CREATE OR REPLACE FUNCTION public.ds2_verify_audit_setbased(aid integer) RETURNS jsonb
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path=pg_catalog,public,pg_temp
SET timezone='UTC' SET datestyle='ISO, YMD' AS $$
DECLARE
   fields text;
   bad_hash_id bigint;
   bad_link_id bigint;
   failed_id bigint;
   checked bigint;
   tail_id bigint;
   tail_hash text;
   head public.audit_chain_heads;
BEGIN
   -- Build the expression once per verification. The writer in 026 hashes all
   -- live columns except event_hash. JSONB orders keys by byte length, then
   -- byte value. Read the column names from the row type so a future column
   -- participates in verification just as it does in ds2_audit_hash.
   SELECT string_agg(format('%L, %s',
             CASE WHEN pos = 1 THEN '{' ELSE ', ' END || to_json(attname::text)::text || ': ',
             CASE
                WHEN atttypid IN ('jsonb'::regtype, 'integer'::regtype, 'bigint'::regtype)
                   THEN format('e.%I::text', attname)
                WHEN atttypid IN ('text'::regtype, 'timestamptz'::regtype)
                   THEN format('to_json(e.%I)::text', attname)
                ELSE format('to_jsonb(e.%I)::text', attname)
             END), ', ' ORDER BY pos)
     INTO fields
     FROM (
        SELECT attname, atttypid, row_number() OVER (
                  ORDER BY octet_length(attname::text), attname::text COLLATE "C") AS pos
        FROM pg_attribute
        WHERE attrelid = 'public.audit_events'::regclass AND attnum > 0
          AND NOT attisdropped AND attname <> 'event_hash'
     ) AS columns;

   -- Emit the same UTF-8 JSONB text directly from the current values. In
   -- particular, each before/after/changes payload needs only its own jsonb_out.
   -- array_to_string's third argument emits JSON null for a SQL NULL field.
   -- No ordered window around the digest: workers can hash independent rows
   -- and return partial count/max/min aggregates from a single snapshot.
   EXECUTE format($hash$
      SELECT count(*), max(e.event_id), min(e.event_id) FILTER (
         WHERE e.event_hash <> encode(sha256(convert_to(
            array_to_string(ARRAY[%s, '}'], '', 'null'), 'UTF8')), 'hex'))
      FROM public.audit_events e
      WHERE e.account_id = $1
   $hash$, fields) INTO checked, tail_id, bad_hash_id USING aid;

   SELECT event_id INTO bad_link_id
   FROM (
      SELECT event_id, previous_hash,
             lag(event_hash, 1, repeat('0',64)) OVER (ORDER BY event_id) AS expected
      FROM public.audit_events
      WHERE account_id = aid AND (bad_hash_id IS NULL OR event_id < bad_hash_id)
   ) AS links
   WHERE previous_hash <> expected
   ORDER BY event_id LIMIT 1;

   failed_id := coalesce(bad_link_id, bad_hash_id);
   IF failed_id IS NOT NULL THEN
      SELECT count(*) INTO checked FROM public.audit_events WHERE account_id = aid AND event_id < failed_id;
      RETURN jsonb_build_object('valid', false, 'failed_event_id', failed_id, 'checked_events', checked);
   END IF;

   SELECT event_hash INTO tail_hash FROM public.audit_events WHERE account_id = aid AND event_id = tail_id;
   SELECT * INTO head FROM public.audit_chain_heads WHERE account_id = aid;
   RETURN jsonb_build_object(
      'valid', CASE WHEN checked = 0 THEN head.account_id IS NULL
                    ELSE head.account_id IS NOT NULL AND head.event_count = checked
                         AND head.event_id = tail_id AND head.event_hash = tail_hash END,
      'checked_events', checked, 'event_id', tail_id, 'hash', coalesce(tail_hash, repeat('0',64)));
END
$$;
