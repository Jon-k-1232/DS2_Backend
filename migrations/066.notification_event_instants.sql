-- Issue 102, first cutover. Single and bulk notifications use different clocks.
-- Review each non-null value in timestamp_writer_evidence using table_name =
-- 'notifications', row_key = '{"notification_id":123}' and its column_name.
-- The original values and their provenance remain available after conversion.
CREATE FUNCTION pg_temp.ds2_notification_instant(id integer, field_name text, wall_time timestamp)
RETURNS timestamptz LANGUAGE plpgsql STABLE STRICT AS $$
DECLARE zone text;
BEGIN
   SELECT writer_zone INTO zone
     FROM public.timestamp_writer_evidence
    WHERE table_name = 'notifications'
      AND row_key = jsonb_build_object('notification_id', id)
      AND column_name = field_name AND original_value = wall_time;
   IF zone IS NULL THEN
      RAISE EXCEPTION 'Missing verified writer zone for notification %, column %', id, field_name;
   END IF;
   RETURN wall_time AT TIME ZONE zone;
END $$;

LOCK TABLE public.timestamp_writer_evidence IN SHARE MODE;
LOCK TABLE public.notifications IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
   IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'notifications'
                AND column_name = 'created_at' AND data_type = 'timestamp without time zone') THEN
      ALTER TABLE public.notifications
         ALTER COLUMN created_at DROP DEFAULT,
         ALTER COLUMN created_at TYPE timestamptz
            USING pg_temp.ds2_notification_instant(notification_id, 'created_at', created_at),
         ALTER COLUMN read_at TYPE timestamptz
            USING pg_temp.ds2_notification_instant(notification_id, 'read_at', read_at),
         ALTER COLUMN expires_at TYPE timestamptz
            USING pg_temp.ds2_notification_instant(notification_id, 'expires_at', expires_at);
      ALTER TABLE public.notifications ALTER COLUMN created_at SET DEFAULT now();
   END IF;
END $$;
DROP FUNCTION pg_temp.ds2_notification_instant(integer, text, timestamp);
