-- Tracker de-duplication must compare a re-upload against the minutes as
-- ORIGINALLY UPLOADED. A reviewer correction (review-work-provenance.js) rewrites
-- timesheet_entries.duration, so a re-upload of the original tracker stopped
-- matching the stored row and was billed again. uploaded_duration is captured
-- once at insert and is immutable afterwards; corrections keep writing duration.
-- Plain SQL, idempotent; scripts/migrate.js (or psql -X -1) owns the single
-- transaction, which also scopes the trigger disable/enable below.
SELECT set_config('app.audit_source','migration/051.timesheet_uploaded_duration',true);
SELECT set_config('app.audit_reason','Record uploaded tracker minutes for duplicate detection',true);
ALTER TABLE timesheet_entries ADD COLUMN IF NOT EXISTS uploaded_duration integer;

CREATE OR REPLACE FUNCTION ds2_timesheet_uploaded_duration() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.uploaded_duration IS NULL THEN NEW.uploaded_duration:=NEW.duration; END IF;
 ELSIF OLD.uploaded_duration IS NOT NULL AND NEW.uploaded_duration IS DISTINCT FROM OLD.uploaded_duration THEN
  RAISE EXCEPTION 'Uploaded tracker minutes are immutable' USING ERRCODE='P0409';
 END IF;
 RETURN NEW;
END $$;

-- Backfill from each existing row's CURRENT duration (a row corrected before
-- this migration keeps its corrected value; the original is not reconstructed).
-- ds2_work_cost_snapshot (045/046) would also rewrite actual_duration_minutes,
-- duration_source and standard_value_snapshot on every touched row, so only that
-- trigger is disabled around the backfill; audit capture stays enabled. ALTER
-- TABLE holds ACCESS EXCLUSIVE until commit, so no other write runs meanwhile.
ALTER TABLE timesheet_entries DISABLE TRIGGER ds2_work_cost_snapshot;
UPDATE timesheet_entries SET uploaded_duration = duration WHERE uploaded_duration IS NULL;
ALTER TABLE timesheet_entries ENABLE TRIGGER ds2_work_cost_snapshot;

DROP TRIGGER IF EXISTS ds2_uploaded_duration ON timesheet_entries;
CREATE TRIGGER ds2_uploaded_duration BEFORE INSERT OR UPDATE ON timesheet_entries FOR EACH ROW EXECUTE FUNCTION ds2_timesheet_uploaded_duration();
