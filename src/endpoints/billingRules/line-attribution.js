'use strict';

// public.ds2_effective_entity (migration 037, the current definition) as set-based joins:
//    COALESCE(eid, legacy_billing_scopes, legacy_financial_entity_attributions, billing_entity_reviews ⋈ billing_entity_resolutions)
// Each lookup is unique on (account_id, table_name, record_id) and a review has at most one resolution
// (review_id UNIQUE), so these LEFT JOINs never add a row, and the COALESCE below picks what the function returns.
// The function is not inlinable (SET search_path), so calling it per row costs three index probes and a function
// call each time. If its definition changes, change this too (scripts/perf/compare-prebill.js proves equality).
const effectiveJoins = (alias, table, key, p) => `
   LEFT JOIN public.legacy_billing_scopes ${p}s ON ${p}s.account_id=${alias}.account_id AND ${p}s.table_name='${table}' AND ${p}s.record_id=${alias}.${key}
   LEFT JOIN public.legacy_financial_entity_attributions ${p}a ON ${p}a.account_id=${alias}.account_id AND ${p}a.table_name='${table}' AND ${p}a.record_id=${alias}.${key}
   LEFT JOIN (public.billing_entity_reviews ${p}v JOIN public.billing_entity_resolutions ${p}r ON ${p}r.review_id=${p}v.review_id AND ${p}r.account_id=${p}v.account_id)
      ON ${p}v.account_id=${alias}.account_id AND ${p}v.table_name='${table}' AND ${p}v.record_id=${alias}.${key}`;
const effectiveEntity = (alias, p) => `COALESCE(${alias}.billing_entity_id, ${p}s.billing_entity_id, ${p}a.billing_entity_id, ${p}r.billing_entity_id)`;

const trackerEntry = `COALESCE(x.source_timesheet_entry_id, (SELECT a.timesheet_entry_id FROM public.ai_category_training_examples a
               WHERE a.account_id = x.account_id AND a.transaction_id = x.transaction_id
               ORDER BY a.training_id LIMIT 1))`;

// Resolve the tracker business once per distinct name among the selected lines.
const trackerCtes = `tracked AS (
         SELECT l.*, te.timesheet_entry_id AS te_id, te.account_id AS te_account_id, COALESCE(te.entity,'') AS te_name,
            ${effectiveEntity('te', 'te_')} AS te_entity
         FROM lines l
         LEFT JOIN public.timesheet_entries te ON te.account_id = l.account_id AND te.timesheet_entry_id = l.tracker_entry_id
         ${effectiveJoins('te', 'timesheet_entries', 'timesheet_entry_id', 'te_')}
      ), names AS MATERIALIZED (
         -- MATERIALIZED: an evaluation boundary. A single-use CTE is otherwise inlined, and a parameterized nested
         -- loop could then rescan it, calling ds2_entity_match per line again. Here it runs once per distinct name.
         SELECT n.te_account_id, n.te_name, public.ds2_entity_match(n.te_account_id, n.te_name) AS ids
         FROM (SELECT DISTINCT te_account_id, te_name FROM tracked WHERE te_id IS NOT NULL) n
      ), resolved AS (
         SELECT k.*, CASE WHEN k.te_id IS NULL THEN NULL
               ELSE COALESCE(CASE WHEN cardinality(m.ids) = 1 THEN m.ids[1] END, k.te_entity) END AS tracker_entity
         FROM tracked k
         LEFT JOIN names m ON k.te_id IS NOT NULL AND m.te_account_id = k.te_account_id AND m.te_name = k.te_name
      )`;

module.exports = { effectiveJoins, effectiveEntity, trackerEntry, trackerCtes };
