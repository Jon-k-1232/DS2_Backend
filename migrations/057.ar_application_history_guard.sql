-- Migration 038 locks the obligation and checks its final balance before this
-- trigger runs. Also check the end-of-day balance across the affected interval.
CREATE OR REPLACE FUNCTION ds2_ar_application_history_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE
   face numeric;
BEGIN
   IF NEW.direction = -1 THEN
      IF NEW.effective_date < (SELECT effective_date FROM ar_applications WHERE application_id = NEW.reversal_of) THEN
         RAISE EXCEPTION 'Reversal predates its application' USING ERRCODE='P0409';
      END IF;
      RETURN NEW;
   END IF;

   SELECT amount INTO face FROM ar_obligations WHERE obligation_id = NEW.obligation_id;
   IF EXISTS (
      SELECT 1 FROM (
         SELECT sum(sum(amount * direction)) OVER (ORDER BY greatest(effective_date, NEW.effective_date)) AS applied
         FROM ar_applications
         WHERE obligation_id = NEW.obligation_id
         GROUP BY greatest(effective_date, NEW.effective_date)
      ) balances WHERE applied + NEW.amount > face
   ) THEN
      RAISE EXCEPTION 'Application exceeds the historical invoice balance. Reduce the allocation and hold any remaining cash as credit.' USING ERRCODE='P0409';
   END IF;
   RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ds2_ar_application_history_guard ON ar_applications;
CREATE TRIGGER ds2_ar_application_history_guard BEFORE INSERT ON ar_applications
FOR EACH ROW EXECUTE FUNCTION ds2_ar_application_history_guard();
