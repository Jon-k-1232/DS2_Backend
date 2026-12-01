'use strict';
// Set-based loaders for the explainer, the pre-bill checks and the domino guard.
// Every function takes a LIST of client ids and runs a fixed number of queries,
// whatever the list length (no per-client loop).
//
// Invoices and write-offs are read through the billing-scoped projection (unqualified
// table names resolve to billing_scope.* while an entity scope is active, see
// utils/auditContext), NOT through public.* with a physical billing_entity_id filter:
// legacy statements keep a NULL stored id and a cutover splits an opening balance into
// per-business slices; the projection is what Create invoices, Account audit and AR read.
const rules = require('../../billingRules/line-rules');
const { TRACKER_BUSINESS, TRACKER_RULES, TRACKER_REASON } = require('../../billingRules/recheck').fragments;
const scope = require('../../billingEntities/entity-context');
const { billingDateToday } = require('../../invoice/billingDate');
const { timed } = require('../../../utils/phaseTiming');

const ids = list => [...new Set((list || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];

/**
 * The same eligibility Create invoices prices with (invoice/workPeriod.restrictWork plus
 * the pricing joins): dated on/before the work-through date, or, when the work-through
 * date is earlier than the billing date, a recurring fee dated up to the billing date;
 * never a skipped occurrence; a job with a job type, or a recurring occurrence.
 *
 * `jobs` names the job relation. Diagnostics read public.customer_jobs, so a line on another
 * business's job stays loaded for the wrong-business detector and the guard. The priced marker
 * (in_period) passes the unqualified, business-scoped `customer_jobs` view that Create invoices
 * joins (invoice-service getTransactionsByCustomerID): a job this business cannot see is not
 * priced, so Explain's "now" equals the grid.
 *
 * `lineBusiness: true` applies that view's visibility rule per line, for a load that spans every business
 * (the pre-bill grid, entity scope "all", where the view hides nothing): the job is visible when it has no
 * stored business (shared) or its effective business is the line's own (migration 049 billing_scope.customer_jobs).
 * `lineEntity` (SQL) names a column already holding the line's effective business (the grid's set-based load,
 * see gridLines). The job side is then its stored business: the visibility test only reaches it when that is
 * NOT NULL, and ds2_effective_entity returns a non-null stored id unchanged (COALESCE(eid, ...)).
 */
function eligibility(period, { jobs = 'public.customer_jobs', lineBusiness = false, lineEntity = null } = {}) {
   // 'any': every unbilled line, whatever its date. The domino guard checks the whole ledger, so a line
   // that only becomes billable next week is already held to its invariants.
   if (period === 'any') return { sql: 'true', bindings: [], test: () => true };
   const billingDate = period?.billingDate || billingDateToday();
   const workThroughDate = period?.workThroughDate || billingDate;
   const occurrence = 'EXISTS (SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=x.transaction_id)';
   const date = workThroughDate < billingDate
      ? { sql: `x.transaction_date <= ? AND (x.transaction_date <= ? OR ${occurrence})`, bindings: [billingDate, workThroughDate] }
      : { sql: 'x.transaction_date <= ?', bindings: [workThroughDate] };
   const visible = !lineBusiness ? '' : lineEntity ? `
                  AND (jj.billing_entity_id IS NULL OR jj.billing_entity_id = ${lineEntity})` : `
                  AND (jj.billing_entity_id IS NULL OR public.ds2_effective_entity(jj.account_id,'customer_jobs',jj.customer_job_id,jj.billing_entity_id)
                     = public.ds2_effective_entity(x.account_id,'customer_transactions',x.transaction_id,x.billing_entity_id))`;
   return {
      sql: `(${date.sql}
         AND NOT EXISTS (SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=x.transaction_id AND o.state='skipped')
         AND (EXISTS (SELECT 1 FROM ${jobs} jj JOIN public.customer_job_types jt ON jt.account_id=jj.account_id AND jt.job_type_id=jj.job_type_id
                WHERE jj.account_id=x.account_id AND jj.customer_job_id=x.customer_job_id${visible}) OR ${occurrence}))`,
      bindings: date.bindings,
      // The same rule as a JS predicate over { transaction_date, recurring, skipped, priced_job, job_visible }, for tests
      // and fakes. job_visible === false: the job is not in the relation (another business's job in the scoped view).
      test: l => {
         const d = String(l.transaction_date).slice(0, 10);
         const inPeriod = workThroughDate < billingDate ? d <= billingDate && (d <= workThroughDate || l.recurring === true) : d <= workThroughDate;
         return inPeriod && l.skipped !== true && ((l.priced_job === true && l.job_visible !== false) || l.recurring === true);
      }
   };
}

/**
 * Work lines (billed and unbilled) with everything the line detectors need:
 * effective business, the job's and its category's owning business, rule reasons
 * (work description / job type / category / unlisted work, plus the tracker's own
 * business named first), and the tracker evidence of the line.
 *
 * `tracker_link_entry_ids` lists the tracker entries that an ingestion training example
 * ties to this transaction. A manual transaction also writes a training example, but with
 * a NULL timesheet_entry_id, so only a real timesheet entry counts as evidence of origin.
 * Unbilled lines are limited to what a statement for `period` would price.
 * `unbilledOnly` narrows to the billable lines the next statement would pick up.
 * `installed: false` (no activation table, loadActivation returned null) marks every line as history.
 *
 * after_branch is true, false, or NULL (unknown). No boundary: true. A line with a created_at compares it. A line
 * with NO created_at (the column is nullable) falls back to its audited insert event; with neither it is NULL,
 * undated history that never fails the tracker-source invariant on that basis alone.
 */
async function loadLines(db, accountId, customerIds, { entityId = null, unbilledOnly = false, period = null, trackerSince = null, pricePeriod = null, installed = true, detectorsOnly = false } = {}) {
   const list = ids(customerIds);
   if (!list.length) return [];
   // The grid (unbilledOnly) has its own set-based query: same rows, same columns, same order (gridLines).
   // Explain and the domino guard keep the query below unchanged.
   // `detectorsOnly` (with unbilledOnly): the same rows, but only the columns the four pre-bill line tests read and in
   // no particular order (see gridLines). The pre-bill load is its only caller.
   if (unbilledOnly) return gridLines(db, accountId, list, { entityId, period, pricePeriod, installed, detectorsOnly });
   // The grid load spans every business, so it applies the pricing view's job visibility per line: a line on a
   // job its business cannot see is not priced and raises no chip (Explain and the guard still load it).
   const eligible = eligibility(period, { lineBusiness: unbilledOnly });
   // The explainer loads EVERY unbilled line (period 'any') so a line the guard would refuse on is visible
   // with its fix, and marks the ones today's statement would price (in_period) for the balances and the chip.
   const priced = period === 'any' && pricePeriod ? eligibility(pricePeriod, { jobs: 'customer_jobs' }) : null;
   // Provenance of a tracker posting that survives the training example (its insert is allowed to fail,
   // see transactions/sharedTransactionFunctions): the transaction's own AUDITED insert image names the
   // source it was created with. Read once per call, for the listed clients, through the customer index.
   // The grid (unbilledOnly) uses neither the provenance nor the tracker-source activation (after_branch): it reads no audit event.
   const withAudit = !unbilledOnly;
   const { rows } = await db.raw(`
      WITH ${withAudit ? `audited AS (
         SELECT v.entity_id::integer AS transaction_id, (v.after_value->>'source_timesheet_entry_id')::integer AS entry_id
         FROM public.audit_events v
         WHERE v.account_id=? AND v.customer_id = ANY(?::int[]) AND v.entity='customer_transactions' AND v.action='insert'
           AND v.after_value->>'source_timesheet_entry_id' IS NOT NULL
      ), ` : ''}lines AS (
         SELECT x.*, public.ds2_effective_entity(x.account_id,'customer_transactions',
            x.transaction_id,x.billing_entity_id) AS entity_id, src.tracker_entity,
            ${withAudit ? `(SELECT array_agg(DISTINCT e.entry_id ORDER BY e.entry_id) FROM (
               SELECT a.timesheet_entry_id AS entry_id FROM public.ai_category_training_examples a
                  JOIN public.timesheet_entries te ON te.account_id=a.account_id AND te.timesheet_entry_id=a.timesheet_entry_id
                  WHERE a.account_id=x.account_id AND a.transaction_id=x.transaction_id AND a.timesheet_entry_id IS NOT NULL
               UNION SELECT au.entry_id FROM audited au WHERE au.transaction_id=x.transaction_id) e) AS tracker_link_entry_ids`
               : 'NULL::integer[] AS tracker_link_entry_ids'},
            ${withAudit ? `(SELECT CASE WHEN b.since IS NULL THEN true WHEN x.created_at IS NOT NULL THEN x.created_at >= b.since
               ELSE (SELECT bool_or(v.occurred_at >= b.since) FROM public.audit_events v WHERE v.account_id=x.account_id AND v.customer_id=x.customer_id
                  AND v.entity='customer_transactions' AND v.entity_id=x.transaction_id::text AND v.action='insert') END
               FROM (SELECT ?::timestamp AS since) b)` : 'NULL::boolean'} AS after_branch${priced ? `,
            ${priced.sql} AS in_period` : ''}
         FROM public.customer_transactions x ${TRACKER_BUSINESS}
         WHERE x.account_id=? AND x.customer_id = ANY(?::int[])
         ${unbilledOnly ? 'AND x.customer_invoice_id IS NULL AND x.is_transaction_billable AND ' + eligible.sql
            : 'AND (x.customer_invoice_id IS NOT NULL OR ' + eligible.sql + ')'}
      )
      SELECT l.transaction_id, l.customer_id, l.entity_id, l.customer_invoice_id, l.is_transaction_billable,
         l.total_transaction, l.quantity, l.transaction_type, l.transaction_date::date::text AS transaction_date,
         concat_ws(' ', l.detailed_work_description, l.note) AS notes, l.customer_job_id,
         j.billing_entity_id AS job_entity_id, c.billing_entity_id AS category_entity_id, t.job_description AS job_label,
         ${rules.reasons} AS rule_reasons, array_remove(ARRAY[${TRACKER_REASON}], NULL) AS tracker_reasons,
         l.source_timesheet_entry_id, l.tracker_link_entry_ids, l.after_branch${priced ? ', l.in_period' : ''}
      FROM lines l ${rules.joins} ${TRACKER_RULES}
      WHERE true ${entityId == null ? '' : 'AND l.entity_id=?'}
      ORDER BY l.customer_id, l.transaction_date, l.transaction_id`,
   [...(withAudit ? [Number(accountId), list, trackerSince] : []), ...(priced ? priced.bindings : []), Number(accountId), list, ...eligible.bindings, ...(entityId == null ? [] : [Number(entityId)])]);
   return installed ? rows : asHistory(rows, 'after_branch');
}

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

/**
 * The pre-bill grid's lines (loadLines with unbilledOnly): the rows, columns and order of the general query, but
 * set-based. Per row the general query calls ds2_effective_entity three times (the line, and twice in the job
 * visibility rule) plus ds2_effective_entity and ds2_entity_match for the tracker business (recheck TRACKER_BUSINESS).
 * Here:
 *   - the line's and the tracker entry's effective business are joins to the same sidecars (effectiveJoins);
 *   - the job visibility rule compares the job's stored business with the line's (eligibility lineEntity);
 *   - the tracker entry is the same one TRACKER_BUSINESS picks (source_timesheet_entry_id, else the first training
 *     example by training_id), and ds2_entity_match runs once per distinct tracker business name, not per line
 *     (the names CTE is MATERIALIZED, so the planner cannot inline it back onto individual lines);
 *   - only the columns the output and the rule joins read are carried through.
 * The rule joins (line-rules), the tracker rules and the output expressions are the shared fragments, unchanged.
 *
 * `detectorsOnly` (the pre-bill load): the same set of lines, narrowed to what explain-logic.preBillChecks reads, which
 * is a set of codes per client + business and so depends on neither the order of the lines nor on columns that only
 * Explain shows. Not selected: transaction_id, total_transaction, quantity, transaction_type, source_timesheet_entry_id,
 * tracker_link_entry_ids, after_branch (and no ORDER BY, so no sort of ~20,000 rows). `notes` is read only by the
 * wrong-year test, which first requires the job label to start with a four-digit year, so it is sent only for lines
 * whose label starts with four digits (a superset of what the test's /^(\d{4})\b/ accepts) and is NULL otherwise.
 * No in_period marker (it is only requested with period 'any').
 */
async function gridLines(db, accountId, list, { entityId = null, period = null, pricePeriod = null, installed = true, detectorsOnly = false } = {}) {
   const eligible = eligibility(period, { lineBusiness: true, lineEntity: 'xe.entity_id' });
   const priced = !detectorsOnly && period === 'any' && pricePeriod ? eligibility(pricePeriod, { jobs: 'customer_jobs' }) : null;
   const notes = `concat_ws(' ', l.detailed_work_description, l.note)`;
   const { rows } = await db.raw(`
      WITH lines AS (
         SELECT x.transaction_id, x.account_id, x.customer_id, x.customer_invoice_id, x.is_transaction_billable,
            ${detectorsOnly ? '' : 'x.total_transaction, x.quantity, x.transaction_type,'} x.transaction_date, x.detailed_work_description, x.note,
            x.customer_job_id, x.general_work_description_id, ${detectorsOnly ? '' : 'x.source_timesheet_entry_id,'} xe.entity_id,
            COALESCE(x.source_timesheet_entry_id, (SELECT a.timesheet_entry_id FROM public.ai_category_training_examples a
               WHERE a.account_id = x.account_id AND a.transaction_id = x.transaction_id
               ORDER BY a.training_id LIMIT 1)) AS tracker_entry_id${priced ? `,
            ${priced.sql} AS in_period` : ''}
         FROM public.customer_transactions x ${effectiveJoins('x', 'customer_transactions', 'transaction_id', 'xe_')}
         CROSS JOIN LATERAL (SELECT ${effectiveEntity('x', 'xe_')} AS entity_id) xe
         WHERE x.account_id=? AND x.customer_id = ANY(?::int[])
         AND x.customer_invoice_id IS NULL AND x.is_transaction_billable AND ${eligible.sql}
      ), tracked AS (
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
      )
      SELECT ${detectorsOnly ? '' : 'l.transaction_id,'} l.customer_id, l.entity_id, l.customer_invoice_id, l.is_transaction_billable,
         ${detectorsOnly ? '' : 'l.total_transaction, l.quantity, l.transaction_type,'} l.transaction_date::date::text AS transaction_date,
         ${detectorsOnly ? `CASE WHEN t.job_description ~ '^[0-9]{4}' THEN ${notes} END` : notes} AS notes, l.customer_job_id,
         j.billing_entity_id AS job_entity_id, c.billing_entity_id AS category_entity_id, t.job_description AS job_label,
         ${rules.reasons} AS rule_reasons, array_remove(ARRAY[${TRACKER_REASON}], NULL) AS tracker_reasons
         ${detectorsOnly ? '' : `, l.source_timesheet_entry_id, NULL::integer[] AS tracker_link_entry_ids, NULL::boolean AS after_branch${priced ? ', l.in_period' : ''}`}
      FROM resolved l ${rules.joins} ${TRACKER_RULES}
      WHERE true ${entityId == null ? '' : 'AND l.entity_id=?'}
      ${detectorsOnly ? '' : 'ORDER BY l.customer_id, l.transaction_date, l.transaction_id'}`,
   [...(priced ? priced.bindings : []), Number(accountId), list, ...eligible.bindings, ...(entityId == null ? [] : [Number(entityId)])]);
   // The narrowed rows have no after_branch column to mark as history.
   return installed || detectorsOnly ? rows : asHistory(rows, 'after_branch');
}

/**
 * Activation boundaries recorded by migration 054, as { code: 'YYYY-MM-DD HH:MM:SS.ffffff' } (database
 * clock text). An account with no row for a code has no boundary: all of its data counts ({} for such an
 * account). A database WITHOUT the table (054 not applied) returns null, a different answer: the guard is
 * not installed, so every row is history (pass `installed: activation != null` to the two loaders).
 */
async function loadActivation(db, accountId) {
   const read = conn => conn.raw('SELECT code, activated_at::text AS activated_at FROM public.client_integrity_activation WHERE account_id=? ORDER BY version', [Number(accountId)]);
   try {
      const result = await (db.isTransaction ? db.transaction(sp => read(sp)) : read(db));
      return Object.fromEntries(((result && result.rows) || []).map(r => [r.code, r.activated_at]));
   } catch (err) {
      if (err && (err.code === '42P01' || /client_integrity_activation/.test(err.message || '') && /does not exist/.test(err.message || ''))) return null;
      throw err;
   }
}

// Rows read while the activation table does not exist were all written before the guard: none is held to the
// tracker-source or statement-balance invariant (after_branch / after_activation false), whatever the SQL said.
const asHistory = (rows, column) => rows.map(r => ({ ...r, [column]: false }));

// Frozen issue evidence: only an issue row written by the current finalize/rebill code (it
// carries the priced statement). captureIssue also records historical statements after the
// fact with { original, legacy: true }; those are NOT evidence of post-branch issuance.
const FROZEN = `
   LEFT JOIN LATERAL (
      SELECT true AS has_issue, s.issued_at,
         (jsonb_typeof(s.payload->'correctionLines')='array') AS is_replacement,
         COALESCE((SELECT sum((t->>'total_transaction')::numeric)
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'transactions'->'allTransactionRecords')='array'
               THEN s.payload->'transactions'->'allTransactionRecords' ELSE '[]'::jsonb END) t
            WHERE t->>'is_transaction_billable'='true'),0) AS frozen_lines_total,
         (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'transactions'->'allTransactionRecords')='array'
               THEN s.payload->'transactions'->'allTransactionRecords' ELSE '[]'::jsonb END) t
            WHERE t->>'is_transaction_billable'='true') AS frozen_line_count,
         COALESCE((SELECT sum((t->>'quantity')::numeric)
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'transactions'->'allTransactionRecords')='array'
               THEN s.payload->'transactions'->'allTransactionRecords' ELSE '[]'::jsonb END) t
            WHERE t->>'is_transaction_billable'='true' AND lower(COALESCE(t->>'transaction_type',''))='time'
              AND t->>'quantity' ~ '^[0-9]+([.][0-9]+){0,1}$'),0) AS frozen_hours,
         CASE WHEN jsonb_typeof(s.payload->'heldCreditApplied')='number' THEN (s.payload->>'heldCreditApplied')::numeric ELSE 0 END AS frozen_credit_applied,
         COALESCE((SELECT sum((g->>'jobWriteOffTotal')::numeric)
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'transactions'->'transactionRecords')='array'
               THEN s.payload->'transactions'->'transactionRecords' ELSE '[]'::jsonb END) g),0) AS folded_writeoffs,
         -- The write-offs the issue counted in total_write_offs (writeOffCalculations), and the job write-offs among
         -- them that the statement listed separately: those carry no customer_invoice_id, so no chain names them.
         CASE WHEN jsonb_typeof(s.payload->'writeOffs'->'writeOffTotal')='number' THEN (s.payload->'writeOffs'->>'writeOffTotal')::numeric ELSE 0 END AS frozen_writeoff_total,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('writeoff_id', w->'writeoff_id', 'writeoff_date', w->'writeoff_date', 'writeoff_amount', w->'writeoff_amount'))
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.payload->'writeOffs'->'writeOffRecords')='array'
               THEN s.payload->'writeOffs'->'writeOffRecords' ELSE '[]'::jsonb END) w
            WHERE COALESCE(jsonb_typeof(w->'customer_invoice_id'),'null')='null'),'[]'::jsonb) AS frozen_job_writeoffs
      FROM public.invoice_issues s
      WHERE s.account_id=i.account_id AND s.invoice_id=i.customer_invoice_id
        AND COALESCE(s.payload->>'legacy','false') <> 'true' AND jsonb_typeof(s.payload->'transactions')='object'
        AND NOT EXISTS (SELECT 1 FROM public.billing_cutover_allocations a WHERE a.account_id=i.account_id AND a.source_root_id=i.customer_invoice_id)
      LIMIT 1
   ) f ON true`;

const STATEMENT_COLUMNS = `
   i.customer_invoice_id, i.customer_id, i.billing_entity_id AS entity_id, i.invoice_number,
   i.invoice_date::text AS invoice_date, i.end_date::text AS end_date, i.created_at::text AS created_at_exact,
   i.beginning_balance, i.total_charges, i.total_write_offs, i.total_amount_due, i.notes,
   COALESCE(f.has_issue, false) AS has_issue, COALESCE(f.is_replacement, false) AS is_replacement,
   f.frozen_lines_total, f.frozen_line_count, f.frozen_hours, f.frozen_credit_applied, f.folded_writeoffs,
   f.frozen_writeoff_total, f.frozen_job_writeoffs,
   (SELECT CASE WHEN b.since IS NULL THEN true WHEN i.created_at IS NOT NULL THEN i.created_at >= b.since
      WHEN f.issued_at IS NOT NULL THEN f.issued_at >= b.since
      ELSE (SELECT bool_or(v.occurred_at >= b.since) FROM public.audit_events v WHERE v.account_id=i.account_id AND v.customer_id=i.customer_id
         AND v.entity='customer_invoices' AND v.entity_id=i.customer_invoice_id::text AND v.action='insert') END
      FROM (SELECT ?::timestamp AS since) b) AS after_activation,
   EXISTS (SELECT 1 FROM public.billing_cutover_allocations a WHERE a.account_id=i.account_id AND a.source_root_id=i.customer_invoice_id) AS cutover_source,
   (SELECT COALESCE(sum(t.total_transaction),0) FROM public.customer_transactions t WHERE t.account_id=i.account_id
      AND t.customer_invoice_id=i.customer_invoice_id AND t.is_transaction_billable) AS stamped_lines_total,
   (SELECT count(*) FROM public.customer_transactions t WHERE t.account_id=i.account_id
      AND t.customer_invoice_id=i.customer_invoice_id AND t.is_transaction_billable) AS stamped_line_count,
   (SELECT count(*) FROM public.customer_transactions t WHERE t.account_id=i.account_id
      AND t.customer_invoice_id=i.customer_invoice_id AND t.is_transaction_billable
      AND t.total_transaction <> trunc(t.total_transaction)) AS stamped_fractional_count`;

/**
 * Statement (parent) rows from the billing-scoped projection, with exact created_at, the stamped
 * lines and, for statements issued by the current code, the frozen issue lines and the job
 * write-offs folded into their charges. Run it inside entity-context.run(entityId).
 */
async function loadStatements(db, accountId, customerIds, { entityId = null, since = null, installed = true } = {}) {
   const list = ids(customerIds);
   if (!list.length) return [];
   // `since`: the statement-balance invariant's activation boundary. A statement created before it is
   // still loaded and explained, but is flagged after_activation=false so it can never open a flag.
   // `installed: false` (no activation table at all) makes every statement historical in the same way;
   // `since` null with the table installed means the account has no boundary, so every statement counts.
   // after_activation is NULL (unknown) for a statement with no created_at (nullable) when neither a frozen issue
   // (its issued_at, written by the current finalize) nor an audited insert dates it: undated history, reviewable
   // in Explain, never a flag on that basis alone. A known boundary is never treated like an absent one.
   const { rows } = await db.raw(`
      SELECT ${STATEMENT_COLUMNS}
      FROM customer_invoices i ${FROZEN}
      WHERE i.account_id=? AND i.customer_id = ANY(?::int[]) AND (i.parent_invoice_id IS NULL OR i.parent_invoice_id=i.customer_invoice_id)
      ${entityId == null ? '' : 'AND i.billing_entity_id=?'}
      ORDER BY i.customer_id, i.invoice_date, i.customer_invoice_id`,
   [since, Number(accountId), list, ...(entityId == null ? [] : [Number(entityId)])]);
   return installed ? rows : asHistory(rows, 'after_activation');
}

/** Prepared / approved drafts for the listed clients. */
async function loadOpenDrafts(db, accountId, customerIds) {
   const list = ids(customerIds);
   if (!list.length) return [];
   return db('statement_drafts').where({ account_id: Number(accountId) }).whereIn('customer_id', list)
      .whereIn('status', ['prepared', 'approved']).select('draft_id', 'customer_id', 'billing_entity_id');
}

/**
 * Held-credit applications that posted a linked compatibility payment (finalize's "Receipt credit" row,
 * payments/receipt-ledger consumeCredit), and their reversals. The timeline lists each such payment once,
 * as the credit it is. One query for the listed clients.
 */
async function loadCreditApplications(db, accountId, customerIds, { entityId = null } = {}) {
   const list = ids(customerIds);
   if (!list.length) return [];
   const { rows } = await db.raw(`
      SELECT a.application_id, a.customer_id, a.billing_entity_id AS entity_id, a.credit_id, a.compatibility_payment_id,
         a.carrying_invoice_id, a.amount, a.direction, a.source_kind
      FROM public.ar_applications a
      WHERE a.account_id=? AND a.customer_id = ANY(?::int[]) AND a.credit_id IS NOT NULL AND a.compatibility_payment_id IS NOT NULL
      ${entityId == null ? '' : 'AND a.billing_entity_id=?'}
      ORDER BY a.application_id`,
   [Number(accountId), list, ...(entityId == null ? [] : [Number(entityId)])]);
   return rows;
}

/**
 * Pre-bill load for the Create invoices grid: ONE query for the unbilled lines the statement for
 * `period` would price, for every listed client, and ONE for each client+business' newest statement
 * with the write-offs created on its bill day before it was created. Two queries in total; both run
 * across all businesses through the scoped projection (entity scope "all"). Because that scope hides no
 * job, the lines query states the pricing view's job visibility per line (eligibility lineBusiness): a line
 * on a job its own business cannot see is not priced by Create invoices and raises no chip.
 */
async function loadPreBillRows(db, accountId, rows, { period = null } = {}) {
   const scopes = [...new Map(rows.map(r => [`${r.customer_id}:${r.billing_entity_id ?? ''}`,
      { customer_id: Number(r.customer_id), entity_id: r.billing_entity_id == null ? null : Number(r.billing_entity_id) }])).values()];
   if (!scopes.length) return { lines: [], statements: [], writeoffs: [] };
   return scope.run(null, async () => {
      // The two queries are independent reads of the same scope list, so they run concurrently: on the pool each
      // takes its own connection (and its own short read-only transaction, as before); on a transaction both share
      // its connection and snapshot with the same per-query context (both are plain reads in entity scope "all").
      // db.raw is still called lines first, statements second, and a failure surfaces the same error as before
      // (the lines query's first, then the statements query's).
      const [linesResult, newestResult] = await Promise.allSettled([
         timed('preBill.lines', () => loadLines(db, accountId, scopes.map(s => s.customer_id), { unbilledOnly: true, detectorsOnly: true, period }), { scopes: scopes.length }),
         timed('preBill.statements', () => db.raw(`
         SELECT k.customer_id, k.entity_id, s.customer_invoice_id, s.invoice_number, s.invoice_date::text AS invoice_date,
            s.end_date::text AS end_date, s.created_at::text AS created_at_exact, s.total_charges, s.total_write_offs,
            (SELECT COALESCE(sum(t.total_transaction),0) FROM public.customer_transactions t WHERE t.account_id=s.account_id
               AND t.customer_invoice_id=s.customer_invoice_id AND t.is_transaction_billable) AS stamped_lines_total,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('writeoff_id', w.writeoff_id, 'writeoff_amount', w.writeoff_amount,
                  'writeoff_date', w.writeoff_date::text, 'created_at_exact', w.created_at::text))
               FROM customer_writeoffs w WHERE w.account_id=? AND w.customer_id=k.customer_id
                 AND w.billing_entity_id IS NOT DISTINCT FROM k.entity_id
                 AND w.created_at >= s.invoice_date::timestamp AND w.created_at < s.created_at), '[]'::jsonb) AS billday
         FROM jsonb_to_recordset(?::jsonb) AS k(customer_id integer, entity_id integer)
         JOIN LATERAL (
            SELECT i.* FROM customer_invoices i
            WHERE i.account_id=? AND i.customer_id=k.customer_id AND i.billing_entity_id IS NOT DISTINCT FROM k.entity_id
              AND (i.parent_invoice_id IS NULL OR i.parent_invoice_id=i.customer_invoice_id)
            -- NULLS LAST: Explain (explain-logic createdKey ordering) treats a same-day statement with a known creation
            -- time as newer than one without, so both screens judge the same statement's bill-day write-offs.
            ORDER BY i.invoice_date DESC, i.created_at DESC NULLS LAST, i.customer_invoice_id DESC LIMIT 1
         ) s ON true`, [Number(accountId), JSON.stringify(scopes), Number(accountId)]), { scopes: scopes.length })
      ]);
      if (linesResult.status === 'rejected') throw linesResult.reason;
      if (newestResult.status === 'rejected') throw newestResult.reason;
      const lines = linesResult.value, { rows: newest } = newestResult.value;
      const statements = newest.map(({ billday, ...s }) => s);
      const writeoffs = newest.flatMap(n => (n.billday || []).map(w => ({ ...w, customer_id: n.customer_id, entity_id: n.entity_id })));
      return { lines, statements, writeoffs };
   });
}

module.exports = { loadLines, loadStatements, loadOpenDrafts, loadCreditApplications, loadPreBillRows, loadActivation, eligibility };
