-- One-off cleanup of the notification backlog for every recipient in one account.
--
-- Dry run (counts only, the default):
--   psql -v account_id=<id> -f scripts/db/notifications-backlog-cleanup.sql
-- Apply:
--   psql -v account_id=<id> -v apply=true -f scripts/db/notifications-backlog-cleanup.sql
--
-- 1. Processed-tracker notices with no expiry expire 14 days after creation.
-- 2. Unread held-row notices without heldEntryIds are marked read once no entry
--    in the account, created at or before the notice (or undated), is still held.
-- Safe to rerun.
\set ON_ERROR_STOP on
\if :{?apply}
\else
   \set apply false
\endif

-- Dry run
SELECT count(*) AS processed_notices_to_expire, count(DISTINCT user_id) AS recipients
FROM notifications
WHERE account_id = :'account_id'::integer
  AND type = 'tracker_upload_processed' AND expires_at IS NULL;

SELECT count(*) AS held_notices_to_mark_read, count(DISTINCT n.user_id) AS recipients
FROM notifications AS n
WHERE n.account_id = :'account_id'::integer
  AND n.type = 'rows_held_for_review' AND n.read_at IS NULL
  AND n.payload->'heldEntryIds' IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM timesheet_entries AS e
    WHERE e.account_id = n.account_id
      AND NOT COALESCE(e.is_processed, false) AND NOT COALESCE(e.is_deleted, false)
      AND e.hold_reason IS NOT NULL
      AND (e.created_at <= n.created_at OR e.created_at IS NULL)
  );

\if :apply
BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE notifications
SET expires_at = created_at + interval '14 days'
WHERE account_id = :'account_id'::integer
  AND type = 'tracker_upload_processed' AND expires_at IS NULL;

UPDATE notifications AS n
SET read_at = CURRENT_TIMESTAMP
WHERE n.account_id = :'account_id'::integer
  AND n.type = 'rows_held_for_review' AND n.read_at IS NULL
  AND n.payload->'heldEntryIds' IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM timesheet_entries AS e
    WHERE e.account_id = n.account_id
      AND NOT COALESCE(e.is_processed, false) AND NOT COALESCE(e.is_deleted, false)
      AND e.hold_reason IS NOT NULL
      AND (e.created_at <= n.created_at OR e.created_at IS NULL)
  );

COMMIT;
\else
\echo 'Dry run only: nothing changed. Re-run with -v apply=true to update.'
\endif
