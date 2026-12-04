-- Issue 102, stage 1. Record reviewed wall clocks at their original precision.
-- A missing row or a NULL zone means that the original instant is unresolved.
-- Use independently dated evidence from the deployment that wrote the value.
CREATE TABLE IF NOT EXISTS public.timestamp_writer_evidence (
   table_name text NOT NULL,
   row_key jsonb NOT NULL CHECK (jsonb_typeof(row_key) = 'object' AND row_key <> '{}'::jsonb),
   column_name text NOT NULL,
   original_value timestamp without time zone NOT NULL,
   writer_zone text CHECK (writer_zone IN ('UTC', 'America/Phoenix')),
   evidence_reference text,
   CHECK (writer_zone IS NULL OR
          (evidence_reference IS NOT NULL AND btrim(evidence_reference) <> '')),
   PRIMARY KEY (table_name, row_key, column_name, original_value)
);
