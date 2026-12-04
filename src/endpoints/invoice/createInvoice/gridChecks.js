'use strict';
const { checkCancelled } = require('../../../utils/readCancellation');
// The per-row "checks" column of the Create invoices grid (pre-bill warnings, never money), shared by
//   GET /invoices/createInvoice/AccountsWithBalance/...            (full or ?checks=deferred)
//   GET /invoices/createInvoice/preBillChecks/:accountID/:userID   (the deferred second step)
// so both produce the SAME object for the same row: { count, codes, status }.
//   status 'ok'          — the detectors ran; codes are theirs (explain-service.preBillChecks).
//   status 'unavailable' — the detectors failed; codes are only what the row itself proves (known()).
//   status 'pending'     — the grid was asked for ?checks=deferred; codes are only what the row itself proves,
//                          and the frontend fetches the real ones from the preBillChecks route.

/** The grid row key the detectors' Map is keyed by. */
const checksKey = row => `${row.customer_id}:${row.billing_entity_id ?? ''}`;

/** The warnings a row proves on its own (attachLateWork columns), without the detectors. */
const known = row => [...(row.openDraftId != null ? ['open_draft'] : []), ...(Number(row.lateCount) > 0 ? ['late_work'] : [])];

const fromRow = status => row => { const codes = known(row); return { count: codes.length, codes, status }; };
const pendingChecks = fromRow('pending');
const unavailableChecks = fromRow('unavailable');

/**
 * Runs the detectors (explain-service.preBillChecks) for `rows` and returns `row => checks`. A failure never throws:
 * it is logged under `label` and every row answers 'unavailable' (a clean result is never claimed).
 * `run` performs the call, so the caller keeps its own phase timing around it.
 */
async function resolveChecks(run, label) {
   let checksMap = new Map(), checksAvailable = true;
   try {
      checksMap = await run();
   } catch (e) {
      checkCancelled();
      checksAvailable = false;
      console.warn(`[${label}] pre-bill checks failed:`, e.message);
   }
   return row => {
      if (!checksAvailable) return unavailableChecks(row);
      return { ...(checksMap.get(checksKey(row)) || { count: 0, codes: [] }), status: 'ok' };
   };
}

const MAX_CHECK_ROWS = 500;
const ID = /^[1-9]\d{0,9}$/;
const validId = s => ID.test(s) && Number(s) <= 2147483647;
const asList = v => (Array.isArray(v) ? v.join(',') : typeof v === 'string' ? v : null);
const badInput = message => Object.assign(new Error(message), { statusCode: 400 });

/**
 * Parses ?customerIds=7,8&entityIds=1,1 (parallel lists; an empty entity entry = no business) into grid-shaped rows
 * { customer_id, billing_entity_id }, first occurrence order, duplicates removed. Throws { statusCode: 400 }.
 */
function parseCheckRows(query) {
   const customers = asList(query.customerIds), entities = asList(query.entityIds);
   if (customers == null || customers.trim() === '') throw badInput('Client IDs are required.');
   if (entities == null) throw badInput('entityIds is required (one entry per client ID; leave an entry empty for no business).');
   const c = customers.split(','), e = entities.split(',');
   if (c.length !== e.length) throw badInput('Client IDs and entityIds must have the same number of entries.');
   if (c.length > MAX_CHECK_ROWS) throw badInput(`At most ${MAX_CHECK_ROWS} rows per request.`);
   const rows = new Map();
   for (let i = 0; i < c.length; i++) {
      const customer = c[i].trim(), entity = e[i].trim();
      if (!validId(customer)) throw badInput('Client IDs must be positive integers.');
      if (entity !== '' && !validId(entity)) throw badInput('entityIds must be positive integers or empty.');
      const row = { customer_id: Number(customer), billing_entity_id: entity === '' ? null : Number(entity) };
      if (!rows.has(checksKey(row))) rows.set(checksKey(row), row);
   }
   return [...rows.values()];
}

/**
 * The billing day the grid resolved (billingDateToday() at the start of its request). The grid route sends it in this
 * response header (the body is unchanged) and the checks route accepts it back as ?billingDate=, so the checks are
 * computed for the grid's own period, or refused (409 BILLING_DATE_CHANGED) when the billing day has moved on since.
 * Omitted, the checks route uses its own billing day (as the grid does), without the midnight guard.
 */
const BILLING_DATE_HEADER = 'X-Billing-Date';

/**
 * Validates ?billingDate= (the grid's X-Billing-Date echoed back): a real YYYY-MM-DD, or null when the parameter is
 * omitted (the caller then uses its own billing day). Present but empty or malformed throws { statusCode: 400 }.
 */
function parseBillingDate(value) {
   if (value === undefined) return null;
   if (value === '') throw badInput(`billingDate must be a valid YYYY-MM-DD (echo the grid response's ${BILLING_DATE_HEADER} header) or be omitted.`);
   const stamp = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value + 'T00:00:00Z') : NaN;
   if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== value) throw badInput('billingDate must be a valid YYYY-MM-DD.');
   return value;
}

module.exports = { checksKey, known, pendingChecks, unavailableChecks, resolveChecks, parseCheckRows, parseBillingDate, BILLING_DATE_HEADER, MAX_CHECK_ROWS };
