'use strict';
const { mapRows, runBatches } = require('../../utils/cooperative');
const { id, text } = require('../../utils/ledgerAction');
const audit = require('../../utils/auditContext');
const { ruleError, lockCustomerLedger } = require('../payments/ledger-helpers');
const rules = require('./line-rules');
const { effectiveJoins, effectiveEntity, trackerEntry, trackerCtes } = require('./line-attribution');
const transactions = require('../transactions/sharedTransactionFunctions');
const { loadInternalCustomerIds } = require('../timesheets/internal-customers');

// The tracker row a line came from records which of our businesses the employee worked
// for. Legacy (pre-split) work was all filed under the default business, so a
// Kimmel Financial line looks like tax-firm work in the ledger; its tracker business
// rules (e.g. "only listed work types are billed") must still apply. Checked on the
// 2026-11-28 production copy: ~1,900 unbilled "Securities Paperwork" lines.
const TRACKER_BUSINESS = `
   LEFT JOIN LATERAL (
      -- The business NAME the employee wrote on the tracker comes first: the cutover
      -- reassigned legacy tracker rows to the default business, so their effective
      -- entity no longer says who the work was for.
      SELECT COALESCE((SELECT CASE WHEN cardinality(m.ids) = 1 THEN m.ids[1] END
            FROM (SELECT public.ds2_entity_match(te.account_id, COALESCE(te.entity,'')) AS ids) m),
         public.ds2_effective_entity(te.account_id,'timesheet_entries',te.timesheet_entry_id,te.billing_entity_id)) AS tracker_entity
      FROM public.timesheet_entries te
      WHERE te.account_id = x.account_id AND te.timesheet_entry_id = COALESCE(x.source_timesheet_entry_id,
         (SELECT a.timesheet_entry_id FROM public.ai_category_training_examples a
           WHERE a.account_id = x.account_id AND a.transaction_id = x.transaction_id
           ORDER BY a.training_id LIMIT 1))
   ) src ON true`;
const TRACKER_RULES = `
   LEFT JOIN public.billing_entities tb ON tb.account_id=l.account_id AND tb.billing_entity_id=l.tracker_entity
   LEFT JOIN public.billability_rules twr ON twr.account_id=l.account_id AND twr.billing_entity_id=tb.billing_entity_id
      AND twr.subject_kind='work_description' AND twr.subject_id=w.general_work_description_id`;
const TRACKER_REASON = `CASE WHEN tb.billing_entity_id IS NOT NULL AND tb.billing_entity_id IS DISTINCT FROM b.billing_entity_id
   AND (twr.is_billable=false OR (tb.bill_unlisted_work=false AND twr.rule_id IS NULL))
   THEN concat('Tracker business ', tb.name, ': not billable there') END`;

async function candidates(db, accountId, entityId, transactionId, { includeEffectiveEntity = false } = {}) {
   // The firm's own clients are never invoiced (Create invoices leaves them out), so
   // their internal time is not a billing risk and is not re-checked here.
   const internal = [...await loadInternalCustomerIds(db, accountId)].map(Number);
   const { rows } = await db.raw(`
      WITH lines AS (
         SELECT x.account_id, x.transaction_id, x.customer_id, x.transaction_date, x.total_transaction,
            x.general_work_description_id, x.customer_job_id, ${effectiveEntity('x', 'xe_')} AS entity_id,
            ${trackerEntry} AS tracker_entry_id
         FROM public.customer_transactions x ${effectiveJoins('x', 'customer_transactions', 'transaction_id', 'xe_')}
         WHERE x.account_id=? AND x.customer_invoice_id IS NULL AND x.is_transaction_billable
           AND NOT (x.customer_id = ANY(?::int[]))
         ${transactionId == null ? '' : 'AND x.transaction_id=?'}
         ${entityId == null ? '' : `AND ${effectiveEntity('x', 'xe_')}=?`}
      ), ${trackerCtes}, checked AS (
         SELECT l.transaction_id AS "transactionId", l.customer_id AS "customerId",
            ${includeEffectiveEntity ? 'l.entity_id AS "effectiveEntityId",' : ''}
            l.transaction_date::date::text AS date, l.total_transaction AS amount,
            array_remove(array_cat(${rules.reasons}, ARRAY[${TRACKER_REASON}]), NULL) AS reasons,
            ${rules.wrongBusiness} AS wrong
         FROM resolved l ${rules.joins} ${TRACKER_RULES}
      )
      SELECT * FROM checked WHERE wrong OR cardinality(reasons)>0 ORDER BY "transactionId"
   `, [accountId, internal, ...[transactionId, entityId].filter(v => v != null)]);
   return rows;
}
// wrongBusiness: the line sits on a job of another business. It is listed for a
// manual fix and never changed by the re-check.
function present({ wrong, reasons, amount, ...row }) {
   return { ...row, amount: Number(amount), wrongBusiness: Boolean(wrong),
      reasons: wrong ? [...reasons, 'Job belongs to another business'] : reasons };
}
async function recheck(db, accountId, actorId, body) {
   if (typeof body.dryRun !== 'boolean') throw ruleError('dryRun must be a boolean.', 400);
   const reason = text(body.reason, 'Reason', 500);
   if (reason.length < 3) throw ruleError('Reason must be at least three characters.', 400);
   const entityId = body.entityId == null ? null : id(body.entityId);
   if (entityId !== null) await require('./billingRules-service').pricingEntity(db, accountId, entityId);
   const rows = await candidates(db, accountId, entityId);
   if (body.dryRun) return runBatches(mapRows(rows, present));
   const results = [];
   for (const row of rows) {
      const item = { ...present(row), applied: false };
      if (!row.wrong) {
         try {
            const applied = await db.transaction(trx => audit.isolate(trx, async () => {
               await lockCustomerLedger(trx, accountId, row.customerId);
               const [current] = await candidates(trx, accountId, entityId, row.transactionId);
               if (!current || current.customerId !== row.customerId) {
                  throw ruleError('Line changed or no longer matches the rules.', 409);
               }
               Object.assign(item, present(current));
               if (current.wrong) return;
               await audit.setReason(trx, reason);
               await transactions.updateTransactionCore(trx, { accountId, actorId,
                  transaction: { transactionID: row.transactionId, customerID: row.customerId },
                  markNotBillable: true });
               return true;
            }));
            item.applied = applied === true;
         } catch (err) {
            item.error = err.statusCode >= 400 && err.statusCode < 500 ? err.message : 'Could not update this line.';
         }
      }
      results.push(item);
   }
   return results;
}
module.exports = recheck;
module.exports.candidates = candidates;
module.exports.present = present;
// Shared with the account explainer so it prices a line's rule reasons (including the
// tracker business attribution by NAME first) exactly the way the re-check does.
module.exports.fragments = { TRACKER_BUSINESS, TRACKER_RULES, TRACKER_REASON };
