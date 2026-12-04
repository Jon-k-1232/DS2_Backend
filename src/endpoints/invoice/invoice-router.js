const { readHandler, runRead, checkCancelled, CancelledError } = require('../../utils/readCancellation');
const { errorHandler, sendDatabaseError } = require('../../serverResponses/errors');
const express = require('express');
const path = require('path');
const { enforceAccountId } = require('../auth/account-scope');
const entityContext = require('../billingEntities/entity-context');
const invoiceRouter = express.Router();
invoiceRouter.param('accountID', enforceAccountId);
const { workPeriod } = require('./workPeriod');
const { attachLateWork } = require('./lateWork');
invoiceRouter.use('/drafts', require('./statementDrafts/router'));
const invoiceService = require('./invoice-service');
const accountService = require('../account/account-service');
const transactionsService = require('../transactions/transactions-service');
const paymentsService = require('../payments/payments-service');
const writeOffsService = require('../writeOffs/writeOffs-service');
const retainersService = require('../retainer/retainer-service');
const jsonParser = express.json();
const { sanitizeFields } = require('../../utils/sanitizeFields');
const { findCustomersNeedingInvoices } = require('./invoiceEligibility/invoiceEligibility');
const { loadInternalCustomerIds } = require('../timesheets/internal-customers');
const { createGrid, readGrid, filterGridByColumnName, generateTreeGridData, readTreeGrid } = require('../../utils/gridFunctions');
const { fetchInitialQueryItems } = require('./createInvoice/createInvoiceQueries');
const { readBillingSnapshot } = require('./createInvoice/billingSnapshot');
const { runBatches, mapRows } = require('../../utils/cooperative');
const { calculateInvoices } = require('./createInvoice/invoiceCalculations/calculateInvoices');
const { addInvoiceDetails } = require('./createInvoice/addDetailToInvoice/addInvoiceDetail');
const { createPDFInvoices } = require('../../utils/createAndSavePDFs');
const { createCsvData } = require('./createInvoiceCsv/createInvoiceCsv');
const { createAndSaveZip } = require('../../pdfCreator/zipOrchestrator');
const dataInsertionOrchestrator = require('./invoiceDataInsertions/dataInsertionOrchestrator');
const { requireManagerOrAdmin } = require('../auth/jwt-auth');
const { getObject } = require('../../utils/s3');
const { resolveOwnDownloadPrefixes, isAuthorizedDownloadKey } = require('../../utils/downloadAuthorization');
const { getPaginationParams, getPaginationMetadata } = require('../../utils/pagination');
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
dayjs.extend(require('dayjs/plugin/timezone'));
const { randomUUID } = require('crypto');
const { validateSelection } = require('./creditSelection');
const { ruleError, lockCustomerLedger } = require('../payments/ledger-helpers');
const { committedResponse } = require('../../utils/committedResponse');
const phaseTiming = require('../../utils/phaseTiming');
const gridChecks = require('./createInvoice/gridChecks');
// Set false to compare the grid against full statement reads, including all child chains.
const USE_GRID_INVOICE_INPUTS = true;

// The firm's billing calendar day (America/Phoenix by default) — see billingDate.js.
const { billingDateToday } = require('./billingDate');

// Yield between clients while pricing a grid or preview.
const priceInvoices = (rows, inputs) => runBatches(mapRows(rows, row => calculateInvoices([row], inputs)[0], 1));

// GET all invoices
invoiceRouter.route('/getInvoices/:accountID/:invoiceID').get(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   const activeInvoices = await invoiceService.getInvoices(db, accountID);

   // Return Object
   const activeInvoiceData = {
      activeInvoices,
      grid: createGrid(activeInvoices),
      treeGrid: generateTreeGridData(activeInvoices, 'customer_invoice_id', 'parent_invoice_id')
   };

   res.send({
      activeInvoiceData,
      message: 'Successfully retrieved invoices.',
      status: 200
   });
});

// Delete invoice
invoiceRouter
   .route('/deleteInvoice/:accountID/:invoiceID')
   .all(requireManagerOrAdmin)
   .delete(async (req, res, next) => {
      const db = req.app.get('db');
      const { accountID, invoiceID } = req.params;

      try {
         // Row type first: a snapshot always has its payment/write-off tagged, so
         // the generic "linked rows" refusal would hide the useful guidance.
         const [targetInvoice] = await invoiceService.getInvoiceByInvoiceRowID(db, accountID, invoiceID);
         if (!targetInvoice) throw ruleError('Invoice not found.', 404);
         await require('./sentInvoiceLocks').assertUnlocked(db, accountID, 'customer_invoices', invoiceID);
         if (targetInvoice.parent_invoice_id) {
            // Snapshot rows exist only as the ledger trail of a payment or
            // write-off; removing one directly desynchronises the chain.
            throw ruleError('This row is a payment/write-off snapshot. Delete or reverse the payment or write-off instead.', 409);
         }

         // check from transactions, writeoffs, and retainers, payments, and writeoffs
         const foundTransactions = await transactionsService.getTransactionsForInvoice(db, accountID, invoiceID);
         const foundPayments = await paymentsService.getPaymentsForInvoice(db, accountID, invoiceID);
         const foundWriteoffs = await writeOffsService.getWriteoffsForInvoice(db, accountID, invoiceID);

         if (foundTransactions.length || foundPayments.length || foundWriteoffs.length) {
            throw ruleError('Cannot delete invoice with transactions, retainers, payments, or writeoffs.', 409);
         }

         // A parent statement that has payment/write-off snapshots, or that
         // absorbed earlier balances into its beginning_balance (those rows were
         // zeroed and marked absorbed_by), IS the customer's ledger position.
         // Deleting it would erase collectible debt with nothing to fall back on.
         if (/\[absorbed_by:[^\]]+\]/.test(targetInvoice.notes || '')) {
            throw ruleError(`Invoice ${targetInvoice.invoice_number} was rolled into a later statement (see its notes) and is part of that statement's history; it cannot be deleted.`, 409);
         }
         if (!targetInvoice.parent_invoice_id) {
            const latestChild = await invoiceService.getLatestChildInvoice(db, accountID, invoiceID);
            if (latestChild) {
               throw ruleError(`Invoice ${targetInvoice.invoice_number} has payment or write-off activity recorded against it and cannot be deleted. Delete or reverse those entries first.`, 409);
            }
            const absorbedRows = await invoiceService.countRowsAbsorbedBy(db, accountID, targetInvoice.customer_id, targetInvoice.invoice_number);
            if (absorbedRows > 0 || Number(targetInvoice.beginning_balance) !== 0) {
               throw ruleError(
                  `Invoice ${targetInvoice.invoice_number} rolled ${absorbedRows} earlier statement row(s) into its beginning balance ($${Number(targetInvoice.beginning_balance).toFixed(2)}). Deleting it would erase that debt; void it with an adjustment instead.`, 409
               );
            }
         }

         await db.transaction(async trx => {
            // Re-check dependencies under the customer lock so a payment posted
            // between the checks above and the delete cannot be orphaned. The
            // ledger lock also records the financial write, so the domino guard
            // checks this client (and the statement's business) after the commit.
            await lockCustomerLedger(trx, accountID, targetInvoice.customer_id);
            if (targetInvoice.billing_entity_id != null) {
               require('../../utils/integrityHook').noteFinancialWrite(trx, accountID, targetInvoice.customer_id, [targetInvoice.billing_entity_id]);
            }
            // The structural/history guards above ran unlocked: a finalize that
            // committed in between may have rolled this statement into a newer
            // one (zeroed + `[absorbed_by:…]`). Re-read the row under the lock
            // and repeat them, or the successor's beginning balance loses the
            // statement that explains it.
            const current = await trx('customer_invoices').where({ account_id: accountID, customer_invoice_id: invoiceID }).forNoKeyUpdate().first();
            if (!current) throw ruleError('Invoice not found.', 404);
            if (Number(current.customer_id) !== Number(targetInvoice.customer_id)) throw ruleError('Invoice changed client while being deleted; refresh and try again.', 409);
            const absorbedNow = await invoiceService.countRowsAbsorbedBy(trx, accountID, current.customer_id, current.invoice_number);
            if (current.parent_invoice_id || /\[absorbed_by:[^\]]+\]/.test(current.notes || '') || Number(current.beginning_balance) !== 0 || absorbedNow > 0) {
               throw ruleError(`Invoice ${current.invoice_number} became part of statement history while being deleted (a later statement rolled it forward); it cannot be deleted.`, 409);
            }
            const [txns, pays, wos, kids] = await Promise.all([
               trx('customer_transactions').where({ account_id: accountID, customer_invoice_id: invoiceID }).count({ count: '*' }).first(),
               trx('customer_payments').where({ account_id: accountID, customer_invoice_id: invoiceID }).count({ count: '*' }).first(),
               trx('customer_writeoffs').where({ account_id: accountID, customer_invoice_id: invoiceID }).count({ count: '*' }).first(),
               trx('customer_invoices').where({ account_id: accountID, parent_invoice_id: invoiceID }).count({ count: '*' }).first()
            ]);
            if ([txns, pays, wos, kids].some(r => Number(r?.count || 0) > 0)) {
               throw ruleError('Invoice gained linked activity while being deleted; refresh and try again.', 409);
            }
            await invoiceService.deleteInvoice(trx, invoiceID, accountID);
         });
         return committedResponse(res, 'Successfully deleted invoice.', async () => {
            const activeInvoices = await invoiceService.getInvoices(db, accountID);
            return { invoicesList: { activeInvoiceData: {
               activeInvoices,
               grid: createGrid(activeInvoices),
               treeGrid: generateTreeGridData(activeInvoices, 'customer_invoice_id', 'parent_invoice_id')
            } } };
         });
      } catch (error) {
         return errorHandler(error, req, res, next);
      }
   });

// Get accounts with a balance to generate invoices
invoiceRouter.route('/createInvoice/AccountsWithBalance/:accountID/:invoiceID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   const billingDate = billingDateToday();
   // The firm's own entities (timesheets/internal-customers.js) are never billed. Their
   // internal time was historically saved as billable and cleared with write-offs, so the
   // engine would otherwise offer the firm a credit statement to itself.
   let period;
   try { period = workPeriod(req.query.workThroughDate, billingDate); }
   catch (err) { return res.status(400).send({ status: 400, message: err.message }); }
   // ?checks=deferred (progressive loading): the pre-bill checks phase is skipped entirely (neither its load nor its
   // logic starts) and every row's checks say { status: 'pending' } with the codes the row itself proves; the frontend
   // then asks GET /createInvoice/preBillChecks for the real ones. Every other byte of the response is unchanged.
   // No parameter (or checks=full) = the complete response, as before.
   const checksMode = req.query.checks;
   if (checksMode !== undefined && checksMode !== 'deferred' && checksMode !== 'full') {
      return res.status(400).send({ status: 400, message: "checks must be 'deferred' or 'full'." });
   }
   const deferChecks = checksMode === 'deferred';
   // Phases run as early as their inputs allow. Every read here is its own short read-only transaction on a pooled
   // connection (utils/auditContext), so concurrency changes no snapshot semantics: the phases never shared one.
   // Each phase's outcome is captured (settle) and examined in the ORIGINAL order, so the same failure yields the
   // same response and the same log lines; a phase nobody examines (an earlier one failed) is simply discarded.
   const settle = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
   const routeStart = phaseTiming.begin('route');
   const internalP = settle(phaseTiming.timed('internalIds', () => loadInternalCustomerIds(db, Number(accountID))));
   const foundP = settle(phaseTiming.timed('eligibility', () => findCustomersNeedingInvoices(db, accountID, billingDate, period)));
   const internal = await internalP;
   checkCancelled();
   if (!internal.ok) {
      return res.status(500).send({ status: 500, message: 'Unable to identify internal clients. Refresh before selecting invoices.' });
   }
   const internalIds = internal.value;
   const found = await foundP;
   checkCancelled();
   if (!found.ok) return res.status(500).send({ status: 500, message: 'Unable to load billing eligibility.' });

   // attachLateWork only adds late-work columns to each row (same rows, same order, same customer_id and
   // billing_entity_id). The engine, the audit lookup and the pre-bill LOAD read nothing but those two ids, so
   // they start now, from the same listed clients, alongside the late-work query.
   const listed = found.value.filter(c => !internalIds.has(Number(c.customer_id)));
   const lateP = settle(phaseTiming.timed('lateWork', () => attachLateWork(db, accountID, found.value, billingDate)));

   // Run the same invoice calculation engine used at submission time so the
   // frontend can show — and accurately filter on — the real invoice total for
   // each customer (retainers, write-offs, etc. all applied).
   // One engine pass per business scope, concurrently: each pass runs in its own entity scope (AsyncLocalStorage)
   // and writes only its own `${customer}:${business}` keys, so the maps hold exactly what the sequential loop wrote.
   let invoiceTotalMap = {};
   const creditMap={};
   const engineP = settle(phaseTiming.timed('engine', async () => {
      const scope=require('../billingEntities/entity-context');
      const groups=[...new Set(listed.map(c=>c.billing_entity_id || null))];
      return Promise.all(groups.map(entityId => scope.run(entityId,async()=>{
         const invoicesToCreate=listed.filter(c=>(c.billing_entity_id || null)===entityId).map(c=>({customer_id:c.customer_id,showWriteOffs:false}));
         const invoiceQueryData=await phaseTiming.timed('engine.business',
            () => fetchInitialQueryItems(db, Object.fromEntries(invoicesToCreate.map(c => [c.customer_id, c])),
               accountID, { billingDate, ...period, gridOnly: USE_GRID_INVOICE_INPUTS }), { clients: invoicesToCreate.length });
         const t = phaseTiming.begin('engine.calculate', { clients: invoicesToCreate.length });
         try { return { entityId, invoices: await priceInvoices(invoicesToCreate, invoiceQueryData) }; } finally { phaseTiming.end(t); }
      })));
   }));

   // Most recent audit per customer (see below): its only input is the listed customer ids, in order.
   const auditsP = settle(phaseTiming.timed('audits', () => db('account_audits')
      .select(db.raw('DISTINCT ON (customer_id, billing_entity_id) customer_id, billing_entity_id, created_at AS last_audit_at, audit_balance AS last_audit_balance, app_invoice_total AS last_app_invoice_total'))
      .where('account_id', accountID)
      .whereIn('customer_id', listed.map(c => c.customer_id))
      .where('status', 'completed')
      .orderByRaw('customer_id, billing_entity_id, created_at DESC')));

   // Pre-bill load (explain-service preloadPreBillRows): never rejects, used below only for the same scopes.
   // Not started at all when the checks are deferred.
   const explainService = require('../accountAudit/explain/explain-service');
   const preBillPreload = deferChecks ? null : explainService.preloadPreBillRows(db, accountID, listed, { period });

   const late = await lateP;
   checkCancelled();
   if (!late.ok) return res.status(500).send({ status: 500, message: 'Unable to load billing eligibility.' });
   const eligibleRows = late.value;
   const activeOutstandingBalances = eligibleRows.filter(c => !internalIds.has(Number(c.customer_id)));
   const internalExcludedCount = new Set(eligibleRows.filter(c => internalIds.has(Number(c.customer_id))).map(c => Number(c.customer_id))).size;

   const engine = await engineP;
   checkCancelled();
   if (!engine.ok) {
      return res.status(500).send({ status: 500, message: 'Unable to calculate statement balances. Refresh before selecting invoices.' });
   }
   // Applied in business order, each pass's invoices in calculateInvoices order: the order the sequential loop wrote them.
   for (const { entityId, invoices } of engine.value) {
      for(const inv of invoices){const key=`${inv.customer_id}:${entityId || ''}`;invoiceTotalMap[key]=Number(inv.invoiceTotal || 0);creditMap[key]={held_credit_available:inv.heldCreditAvailable,held_credit_applied:inv.heldCreditApplied,pre_credit_total:inv.preCreditInvoiceTotal};}
   }

   // Merge the real invoice_total into each eligibility row
   const balancesWithTotals = activeOutstandingBalances.map(c => ({
      ...c,...creditMap[`${c.customer_id}:${c.billing_entity_id || ''}`],
      invoice_total: invoiceTotalMap[`${c.customer_id}:${c.billing_entity_id || ''}`] ?? 0,
      is_credit_statement: Number(invoiceTotalMap[`${c.customer_id}:${c.billing_entity_id || ''}`]) < 0
   }));

   // Most recent audit per customer — only counts as "passed" if the audit's
   // independently-recomputed balance matched the app's invoice total.  If the
   // most recent audit FAILED (mismatch), last_audit_at stays null so the grid
   // renders blank instead of a misleading green check.
   // (The query started above, for the same customer ids in the same order: balancesWithTotals keeps the listed rows.)
   let lastAuditMap = {};
   try {
      const audits = await auditsP;
      checkCancelled();
      if (!audits.ok) throw audits.error;
      // Same object as the former reduce with spread (a later row for a key replaces the value, the key keeps its
      // first position), built in linear instead of quadratic time.
      lastAuditMap = {};
      for (const a of audits.value) lastAuditMap[`${a.customer_id}:${a.billing_entity_id || ''}`] = a;
   } catch (e) {
      checkCancelled();
      console.warn('[AccountsWithBalance] audit lookup failed:', e.message);
   }

   // Pre-bill checks: the detectors that change the NEXT statement, for every listed
   // client from two set-based queries. A warning only; a failure here never hides the grid
   // and never blocks submission. When the detectors cannot run, a clean result is NOT claimed:
   // every row says status 'unavailable' and keeps the warnings its own row already proves.
   // The load started above (preloaded); the logic runs here on balancesWithTotals, as before.
   // Deferred: no detector runs; each row says 'pending' (createInvoice/gridChecks.js, shared with the checks route).
   const checksFor = deferChecks ? gridChecks.pendingChecks : await gridChecks.resolveChecks(
      () => phaseTiming.timed('preBill', () => explainService.preBillChecks(db, accountID, balancesWithTotals, { period, preloaded: preBillPreload })),
      'AccountsWithBalance');
   const responseStart = phaseTiming.begin('response');

   const balancesWithAudits = balancesWithTotals.map(c => {
      const a = lastAuditMap[`${c.customer_id}:${c.billing_entity_id || ''}`];
      const passed =
         a &&
         a.last_app_invoice_total != null &&
         a.last_audit_balance != null &&
         Math.abs(Number(a.last_audit_balance) - Number(a.last_app_invoice_total)) < 0.01;
      return {
         ...c,
         last_audit_at: passed ? a.last_audit_at : null,
         checks: checksFor(c)
      };
   });

   const fullGrid = await readGrid(balancesWithAudits);

   // Columns kept in the row payload:
   //   customer_id      — hidden in UI, needed for submission
   //   write_off_count  — hidden in UI, needed by Write Offs Present indicator
   // Count columns (retainer/transaction/invoice) are dropped entirely.
   const activeOutstandingBalancesData = {
      activeOutstandingBalances: balancesWithAudits,
      internalExcludedCount,
      grid: filterGridByColumnName(fullGrid, [
         'billing_entity_id', 'billing_entity_name', 'entity_key', 'customer_id', 'business_name', 'customer_name', 'display_name',
         'write_off_count', 'retainer_event_count', 'outstanding_invoice_total', 'billable_transactions_total',
         'lastWorkThrough', 'lateCount', 'lateAmount', 'lateOldestDate', 'lateAlert', 'openDraftId',
         'invoice_total', 'is_credit_statement', 'last_audit_at', 'last_invoice_number', 'last_invoice_date', 'billed_today', 'checks'
      ])
   };

   // The billing day this response was computed for (body unchanged); the preBillChecks route requires it back.
   res.set(gridChecks.BILLING_DATE_HEADER, billingDate);
   res.send({
      outstandingBalanceList: { activeOutstandingBalancesData },
      message: 'Successfully retrieved balance.',
      status: 200
   });
   phaseTiming.end(responseStart);
   phaseTiming.end(routeStart);
}));

// Pre-bill checks for rows of the Create invoices grid (progressive loading, second step after
// AccountsWithBalance?checks=deferred). ?customerIds=7,8&entityIds=1,1 (parallel lists, max 500 rows; an empty
// entity entry = no business), plus the grid's own workThroughDate and, optionally, ?billingDate= (the grid
// response's X-Billing-Date header, echoed; omitted = this request's billing day, as the grid uses). Answers { checksByRow: { '<customer>:<entity>': checks } } where checks is EXACTLY
// what the full grid route puts on that row: the same detectors (explain-service.preBillChecks) fed the same row
// fields (customer_id, billing_entity_id and attachLateWork's lastWorkThrough/openDraftId/lateCount, read by the same
// function) for the same period. With billingDate echoed the period is the grid's: when the billing day has changed since the grid loaded
// (the two requests straddle billing midnight) nothing is checked and the answer is 409 BILLING_DATE_CHANGED, so the
// frontend reloads the grid instead of mixing two periods. A warning only: it reads no money figure, takes no lock
// and never blocks submission. :userID is ignored (the session identifies the user).
invoiceRouter.route('/createInvoice/preBillChecks/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   const today = billingDateToday();
   let billingDate, period, rows;
   try {
      // Omitted: the handler's own billing day, captured once above (exactly what the grid route does).
      billingDate = gridChecks.parseBillingDate(req.query.billingDate) ?? today;
      rows = gridChecks.parseCheckRows(req.query);
      period = workPeriod(req.query.workThroughDate, billingDate);
   } catch (err) { return res.status(400).send({ status: 400, message: err.message }); }
   if (billingDate !== today) {
      res.set(gridChecks.BILLING_DATE_HEADER, today);
      return res.status(409).send({ status: 409, code: 'BILLING_DATE_CHANGED', billingDate: today,
         message: 'The billing day changed since the Create invoices grid loaded. Reload the grid.' });
   }
   // In a business-scoped request (?entityId=…, entity-context) the grid lists only that business's rows.
   const scoped = entityContext.current();
   if (scoped != null && rows.some(r => r.billing_entity_id !== Number(scoped))) {
      return res.status(400).send({ status: 400, message: 'entityIds must all be the selected business.' });
   }
   try {
      const customerIds = [...new Set(rows.map(r => r.customer_id))];
      const entityIds = [...new Set(rows.map(r => r.billing_entity_id).filter(e => e != null))];
      const [owned, entities] = await Promise.all([
         db('customers').where('account_id', accountID).whereIn('customer_id', customerIds).select('customer_id'),
         entityIds.length ? db('public.billing_entities').where('account_id', Number(accountID)).whereIn('billing_entity_id', entityIds).select('billing_entity_id') : []
      ]);
      if (new Set(owned.map(r => Number(r.customer_id))).size !== customerIds.length) {
         return res.status(404).send({ status: 404, message: 'Selected client was not found in this account.' });
      }
      if (new Set(entities.map(r => Number(r.billing_entity_id))).size !== entityIds.length) {
         return res.status(404).send({ status: 404, message: 'Billing entity not found.' });
      }
   } catch (e) {
      if (sendDatabaseError(e, req, res)) return;
      return res.status(500).send({ status: 500, message: 'Unable to load pre-bill checks.' });
   }

   // The pre-bill load reads only customer_id/billing_entity_id, so it starts now, alongside attachLateWork (which
   // supplies the row fields the detectors read: lastWorkThrough, openDraftId; lateCount for 'unavailable').
   const explainService = require('../accountAudit/explain/explain-service');
   const preload = explainService.preloadPreBillRows(db, accountID, rows, { period });
   let attached;
   try {
      attached = await phaseTiming.timed('checksRoute.lateWork', () => attachLateWork(db, accountID, rows, billingDate));
   } catch (e) {
      if (sendDatabaseError(e, req, res)) return;
      return res.status(500).send({ status: 500, message: 'Unable to load pre-bill checks.' });
   }
   const checksFor = await gridChecks.resolveChecks(
      () => phaseTiming.timed('checksRoute.preBill', () => explainService.preBillChecks(db, accountID, attached, { period, preloaded: preload })),
      'preBillChecks');
   const checksByRow = {};
   for (const row of attached) checksByRow[gridChecks.checksKey(row)] = checksFor(row);
   res.set(gridChecks.BILLING_DATE_HEADER, billingDate);
   res.send({ checksByRow, message: 'Successfully retrieved pre-bill checks.', status: 200 });
}));

// Create an invoice or multiple invoices
invoiceRouter.route('/createInvoice/:accountID/:userID').post(requireManagerOrAdmin, jsonParser, async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   // The acting user comes from the verified session, never from the URL.
   const userID = req.user && req.user.user_id ? req.user.user_id : req.params.userID;

   let committedResult = null;
   async function generate(requestedIDs, requestedInvoices, invoiceCreationSettings, preview) {
      const { isFinalized, isRoughDraft, isCsvOnly, globalInvoiceNote, allowSameDayRebill = false } = invoiceCreationSettings;
      const owned = await db('customers').where('account_id', accountID).whereIn('customer_id', requestedIDs).select('customer_id');
      if (owned.length !== requestedIDs.length) throw ruleError('Selected client was not found in this account.', 404);
      const billingDate = billingDateToday();
      const settings = req.body.invoiceConfiguration.invoiceCreationSettings || {};
      const period = workPeriod(settings.workThroughDate === undefined ? req.body.workThroughDate : settings.workThroughDate, billingDate);
      const runID = randomUUID();

      // Never bill the firm's own entities, in any mode (draft, CSV or finalize). Create
      // Invoice no longer lists them; this also covers a stale page or a direct request.
      const skippedCustomers = [];
      const internalIds = await loadInternalCustomerIds(db, Number(accountID));
      const billableRequests = requestedInvoices.filter(customer => {
         if (!internalIds.has(Number(customer.customer_id))) return true;
         skippedCustomers.push({
            customer_id: Number(customer.customer_id),
            display_name: customer.display_name || customer.customer_name || null,
            code: 'INTERNAL_CLIENT',
            reason: 'Internal client (the firm itself). Its time is internal and is never billed.'
         });
         return false;
      });
      const billableIDs = billableRequests.map(customer => Number(customer.customer_id));

      // Domino guard: an open integrity flag for a client+business blocks finalize and CSV
      // (409). The pre-bill "checks" chip is only a warning; this is the hard stop.
      if ((isFinalized || isCsvOnly) && billableIDs.length) {
         await require('../accountAudit/integrity/integrity-flags').assertNoOpenFlags(db, accountID, billableIDs, req.billingEntity?.billing_entity_id ?? null);
      }

      if (isFinalized && billableIDs.length) {
         const recurring = await require('../recurringCustomer/recurring-billing').prepareForFinalize(db, {
            accountId: Number(accountID), actorId: Number(userID), key: randomUUID(), source: 'finalize',
            body: { billingDate, ...period, entityId: req.billingEntity?.billing_entity_id, customerIds: billableIDs }
         });
         if (recurring.generated || recurring.catchUpRequired) {
            return res.status(409).send({ status: 409, code: 'RECURRING_REVIEW_REQUIRED', recurring, skippedCustomers,
               message: [recurring.generated ? 'Due recurring charges were prepared. Refresh Create Invoice and review them before finalizing.' : 'Recurring catch-up or plan review is required before finalizing this business.',
                  ...(recurring.skippedPlans || []).map(plan => plan.notice)].join(' ') });
         }
      }

      // SAME-DAY RE-FINALIZE GUARD. Running Create Invoice twice in one day for
      // the same customer produced a second parent statement whose beginning
      // balance absorbed the first while both stayed outstanding — the customer's
      // computed debt doubled (4 live cases found in the 2026 ledger). Finalizing
      // now skips customers who already have a statement dated today unless the
      // caller explicitly opts in with allowSameDayRebill (the second statement
      // then absorbs the first by chain identity instead of being summed with it).
      let invoicesToCreate = billableRequests;
      if (isFinalized && !allowSameDayRebill && billableIDs.length) {
         const billedToday = await invoiceService.getParentsOnDate(db, accountID, billableIDs, billingDate);
         const billedTodayByCustomer = billedToday.reduce((map, row) => ({ ...map, [row.customer_id]: row }), {});
         invoicesToCreate = billableRequests.filter(customer => {
            const existing = billedTodayByCustomer[Number(customer.customer_id)];
            if (!existing) return true;
            skippedCustomers.push({
               customer_id: Number(customer.customer_id),
               display_name: customer.display_name || customer.customer_name || null,
               invoice_number: existing.invoice_number,
               reason: `Already finalized today as ${existing.invoice_number}. Re-bill on another day, or resubmit with "allow same-day re-bill" to absorb today's statement into a new one.`
            });
            return false;
         });
      }

      const invoiceGrid = preview ? readGrid : createGrid;
      const invoiceTree = preview ? readTreeGrid : generateTreeGridData;
      if (!invoicesToCreate.length) {
         const activeInvoices = await invoiceService.getInvoices(db, accountID);
         return res.send({
            invoicesWithDetail: [],
            fileLocation: '',
            skippedCustomers,
            invoicesList: { activeInvoiceData: { activeInvoices, grid: await invoiceGrid(activeInvoices), treeGrid: await invoiceTree(activeInvoices, 'customer_invoice_id', 'parent_invoice_id') } },
            message: `No invoices created — ${skippedCustomers.length} customer(s) skipped (see details).`,
            status: 200
         });
      }

      // Create map of customer_id and object as value. Needed later when matching calculated invoices with invoice details
      const invoicesToCreateMap = Object.fromEntries(invoicesToCreate.map(obj => [obj.customer_id, obj]));
      // One consistent REPEATABLE READ snapshot for the ledger fingerprint, the
      // run start time and every pricing input (see billingSnapshot.js): a
      // payment edited and restored while the statements are being rendered can
      // no longer leave an intermediate amount in the calculation. The
      // fingerprint is re-checked under the finalize lock and the commit is
      // refused when the ledger differs from what was priced.
      const { runStartedAt, ledgerFingerprint, accountBillingInformation, invoiceQueryData, lastWorkThrough } = await readBillingSnapshot(db, {
         accountID,
         invoicesToCreateMap,
         guardOpen: isFinalized || isCsvOnly,
         period,
         billingDate
      });
      let calculatedInvoices = preview ? await priceInvoices(invoicesToCreate, invoiceQueryData) : calculateInvoices(invoicesToCreate, invoiceQueryData);

      // A credit is an explicit per-customer choice. Recompute server-side:
      // a debit that turned negative since the grid was loaded is skipped too.
      // Preview remains available and writes no ledger entries.
      if (isFinalized) {
         calculatedInvoices = calculatedInvoices.filter(inv => {
            if (!Number.isFinite(Number(inv.invoiceTotal))) throw new Error('Invalid calculated statement total.');
            if (Number(inv.invoiceTotal) >= 0 || invoicesToCreateMap[inv.customer_id].includeCreditStatement === true) return true;
            const requested = invoicesToCreateMap[inv.customer_id] || {};
            skippedCustomers.push({
               customer_id: Number(inv.customer_id),
               display_name: requested.display_name || requested.customer_name || null,
               invoice_number: null,
               code: 'CREDIT_NOT_SELECTED',
               reason: `Credit balance of $${Math.abs(Number(inv.invoiceTotal)).toFixed(2)} — not selected for a credit statement. Pending activity is unchanged.`
            });
            return false;
         });
         if (!calculatedInvoices.length) {
            const activeInvoices = await invoiceService.getInvoices(db, accountID);
            return res.send({
               invoicesWithDetail: [],
               fileLocation: '',
               skippedCustomers,
               invoicesList: { activeInvoiceData: { activeInvoices, grid: await invoiceGrid(activeInvoices), treeGrid: await invoiceTree(activeInvoices, 'customer_invoice_id', 'parent_invoice_id') } },
               message: `No invoices created — ${skippedCustomers.length} customer(s) skipped (${skippedCustomers.some(c => c.code === 'INTERNAL_CLIENT') ? 'see details' : 'already finalized today or credit balance'}).`,
               status: 200
            });
         }
      }

      const invoicesWithDetail = await addInvoiceDetails(calculatedInvoices, invoiceQueryData, invoicesToCreateMap, accountBillingInformation, globalInvoiceNote, billingDate, { lastWorkThrough });

      let fileLocation = '';

      if (isCsvOnly || isRoughDraft || isFinalized) {
         const csvBuffer = createCsvData(invoicesWithDetail);
         const pdfBuffer = await createPDFInvoices(invoicesWithDetail);
         const filesToZip = pdfBuffer.concat(csvBuffer);

         if (isFinalized) {
            // Ledger first: if the run cannot be committed, no downloadable
            // "final" artifact must exist for it. The statements + CSV report go
            // into one zip under the run id.
            const committedInvoices = await dataInsertionOrchestrator(db, invoicesWithDetail, accountBillingInformation, pdfBuffer, userID, { runStartedAt, billingDate, period, allowSameDayRebill, runID, ledgerFingerprint });
            committedResult = { committed: true, committedInvoices, invoicesWithDetail, skippedCustomers, fileLocation: '', status: 200 };
            fileLocation = await createAndSaveZip(isCsvOnly ? filesToZip : pdfBuffer, accountBillingInformation, 'invoicing/final_invoices', 'zipped_files.zip', { runID });
            committedResult.fileLocation = fileLocation;
         } else if (isCsvOnly && isRoughDraft) {
            fileLocation = await createAndSaveZip(filesToZip, accountBillingInformation, 'invoicing/csv_report_and_draft_invoices', 'zipped_files.zip', { runID });
         } else if (isCsvOnly) {
            fileLocation = await createAndSaveZip([csvBuffer], accountBillingInformation, 'invoicing/csv_report', 'zipped_files.zip', { runID });
         } else if (isRoughDraft) {
            fileLocation = await createAndSaveZip(pdfBuffer, accountBillingInformation, 'invoicing/draft_invoices', 'zipped_files.zip', { runID });
         }
      }

      // get invoices table data
      const activeInvoices = await invoiceService.getInvoices(db, accountID);

      // Return Object
      const activeInvoiceData = {
         activeInvoices,
         grid: await invoiceGrid(activeInvoices),
         treeGrid: await invoiceTree(activeInvoices, 'customer_invoice_id', 'parent_invoice_id')
      };

      const createdCount = isFinalized ? invoicesWithDetail.length : 0;
      const message = isFinalized
         ? `Finalized ${createdCount} invoice(s).${skippedCustomers.length ? ` Skipped ${skippedCustomers.length} customer(s) (see details).` : ''}`
         : 'Successfully generated invoice preview.';

      res.send({
         ...(committedResult || {}),
         invoicesWithDetail,
         fileLocation,
         skippedCustomers,
         invoicesList: { activeInvoiceData },
         message,
         status: 200
      });
   }
   try {
      const requestedIDs = validateSelection(req.body.invoiceConfiguration);
      const { invoicesToCreate, invoiceCreationSettings = {} } = sanitizeFields(req.body.invoiceConfiguration);
      const { isFinalized, isCsvOnly, isRoughDraft } = invoiceCreationSettings;
      const preview = !isFinalized && !isCsvOnly && !isRoughDraft;
      const run = () => generate(requestedIDs, invoicesToCreate, invoiceCreationSettings, preview);
      return await (preview ? runRead(req.signal, run) : run());
   } catch (error) {
      if (error instanceof CancelledError) throw error;
      console.error(`[createInvoice] ${error.message}`);
      if (committedResult) {
         return res.send({
            ...committedResult,
            message: `Finalized ${committedResult.committedInvoices.length} invoice(s).`,
            warnings: ['Billing committed, but the combined download or invoice-list refresh failed. Retrieve the saved individual files from Invoices; do not finalize again.']
         });
      }
      if (sendDatabaseError(error, req, res)) return;
      const status = error.statusCode || (/changed while|another run|another billing run|Nothing was finalized/.test(error.message) ? 409 : 500);
      res.status(status).send({ message: error.message, status, ...(error.customerIds && { customerIds: error.customerIds }),
         ...(error.code === 'INTEGRITY_FLAG_OPEN' && { code: error.code, flagCodes: error.flagCodes }) });
   }
});

// Both issued revisions and legacy originals can be reprinted by storage key.
async function archivedInvoices(trx, accountId, s3Key) {
   const revisions = await trx('invoice_revisions as r').join('invoice_issues as i', function () {
      this.on('i.invoice_id', '=', 'r.invoice_id').andOn('i.account_id', '=', 'r.account_id');
   }).where('r.account_id', accountId).where('r.artifact_key', s3Key)
      .select('i.customer_id', 'i.billing_entity_id', 'r.invoice_id', 'r.revision');
   const originals = await trx('customer_invoices').where({ account_id: accountId, invoice_file_location: s3Key })
      .whereNull('parent_invoice_id').select('customer_id', 'billing_entity_id', 'customer_invoice_id');
   const revised = new Set(revisions.map(row => row.invoice_id));
   return revisions.concat(originals.filter(row => !revised.has(row.customer_invoice_id)).map(row => ({
      customer_id: row.customer_id, billing_entity_id: row.billing_entity_id, invoice_id: row.customer_invoice_id, revision: null
   })));
}

invoiceRouter.route('/downloadFile/:accountID/:userID').get(async (req, res) => {
   try {
      const { accountID } = req.params;
      const rawLocation = req.query.fileLocation;

      if (typeof rawLocation !== 'string' || rawLocation.trim().length === 0) {
         throw new Error('Invalid or no file path.');
      }

      // No decoding here: Express's own query-string parser already decodes
      // the value once, and a SECOND decode is exactly how a double-encoded
      // separator (e.g. '..' sent as %252e%252e) would have smuggled a
      // traversal past validation. Anything left over is taken literally and
      // must pass the syntax + ownership checks below as-is (see
      // utils/downloadAuthorization.js for the full rationale).
      const s3Key = rawLocation.trim();

      // Authorize BEFORE touching S3: resolve the areas of the bucket this
      // authenticated account actually owns for this route (its invoicing exports) and refuse anything else — including the shared
      // time-tracking template and any other account's prefix — with a 403,
      // never a silent normalize-and-continue. See finding 1,
      // review/full-audit-2026-09: this route used to fetch whatever key it
      // was handed, which let a key obtained from the (separately-guarded)
      // GET /time-tracking/template/list route be downloaded here instead.
      const db = req.app.get('db');
      const [accountRow] = await accountService.getAccount(db, accountID);
      // Astra round 9, finding 1: storage_slug (immutable), not account_name
      // (mutable) — see utils/storageSlug.js.
      const allowedPrefixes = resolveOwnDownloadPrefixes({ storageSlug: accountRow?.storage_slug });

      if (!isAuthorizedDownloadKey(s3Key, allowedPrefixes)) {
         return res.status(403).send({ message: 'You do not have access to this file.', status: 403 });
      }

      if (req.billingEntity) {
         // Look across the account's effective entity views to distinguish a
         // different business's archive from a batch export with no invoice row.
         let archived;
         try {
            archived = await entityContext.run(null, () => db.transaction(trx => archivedInvoices(trx, Number(accountID), s3Key)));
         } catch (error) {
            if (sendDatabaseError(error, req, res)) return;
            return res.status(500).send({ status: 500, message: 'Unable to verify the invoice business. Please retry.' });
         }
         const individualArchive = s3Key.startsWith(`${accountRow.storage_slug}/invoicing/invoice_images/`);
         if ((archived.length || individualArchive) && !archived.some(row => row.billing_entity_id === req.billingEntity.billing_entity_id)) {
            return res.status(404).send({ status: 404, message: 'Invoice not found.' });
         }
      }

      try {
         const { body, metadata } = await getObject(s3Key);

         if (!body || !Buffer.isBuffer(body)) {
            throw new Error('File does not exist.');
         }

         const filename = path.basename(s3Key);

         // Opening an archived invoice is a reprint action, not another money
         // event. Draft exports have no issued membership and log nothing.
         try {
            await db.transaction(async trx => {
               const archived = await archivedInvoices(trx, Number(accountID), s3Key);
               if (archived.length) await trx('audit_actions').insert(archived.map(row => ({
                  account_id: Number(accountID), customer_id: row.customer_id, action: 'invoice_reprint',
                  detail: { invoice_id: row.invoice_id, revision: row.revision, artifact_key: s3Key }
               })));
            });
         } catch (error) {
            if (sendDatabaseError(error, req, res)) return;
            return res.status(500).send({status:500,message:'Unable to record the invoice reprint. Please retry.'});
         }

         if (metadata?.contentType) {
            res.set('Content-Type', metadata.contentType);
         }

         if (metadata?.contentLength) {
            res.set('Content-Length', `${metadata.contentLength}`);
         }

         return res.status(200).attachment(filename).send(body);
      } catch (s3Error) {
         console.warn(`Unable to retrieve ${s3Key} from S3: ${s3Error.message}`);
      }

      throw new Error('File does not exist.');
   } catch (error) {
      if (sendDatabaseError(error, req, res)) return;
      res.status(400).send({
         message: error.message
      });
   }
});

// fetch invoice details
invoiceRouter.route('/getInvoiceDetails/:invoiceID/:accountID/:userID').get(async (req, res) => {
   const db = req.app.get('db');
   const { accountID, invoiceID } = req.params;

   const [invoiceDetails] = await invoiceService.getInvoiceByInvoiceRowID(db, accountID, invoiceID);
   if (!invoiceDetails) {
      return res.status(404).send({ message: 'Invoice not found.', status: 404 });
   }
   const { start_date, end_date, customer_id } = invoiceDetails;
   // Update the remaining balance on the invoice. In either case of fetching the selected invoice, or the parent invoice, the current remaining balance is required to be fetched.
   // The chain's current balance lives on its latest snapshot: resolve the root
   // first (a snapshot id used to return nothing and left the stale value).
   const chainRootID = invoiceDetails.parent_invoice_id || Number(invoiceID);
   const currentBalance = await invoiceService.getRemainingInvoiceAmount(db, accountID, chainRootID);
   invoiceDetails.current_remaining_balance = currentBalance?.remaining_balance_on_invoice ?? invoiceDetails.remaining_balance_on_invoice;
   const sentHistory = await require('./invoiceExceptions').readHistory(db, Number(accountID), Number(chainRootID));
   invoiceDetails.sent_locked = sentHistory.sent_locked;
   invoiceDetails.locked_invoice_number = sentHistory.locked_invoice_number;
   const frozenContact = sentHistory.issue?.payload?.customerContactInformation;
   if (frozenContact) {
      for (const field of ['customer_street','customer_city','customer_state','customer_zip','customer_email','customer_phone']) if (frozenContact[field] !== undefined) invoiceDetails[field] = frozenContact[field];
      invoiceDetails.customer_name = frozenContact.display_name || invoiceDetails.customer_name;
   }
   if (!sentHistory.sent_locked && currentBalance) invoiceDetails.remaining_balance_on_invoice = currentBalance.remaining_balance_on_invoice;

   // Payments and write-offs are tagged to the SNAPSHOT row they created, not to
   // the parent — read the whole chain so the Payments / Write-offs tabs are not
   // empty for every statement that has activity.
   const chainRowIDs = await invoiceService.getInvoiceChainRowIDs(db, accountID, chainRootID);
   const invoiceTransactions = await db('customer_transactions').where('account_id', accountID).whereIn('customer_invoice_id', chainRowIDs);
   const invoicePayments = await db('customer_payments').where('account_id', accountID).whereIn('customer_invoice_id', chainRowIDs).orderBy('created_at', 'asc');
   const invoiceWriteoffs = await db('customer_writeoffs').where('account_id', accountID).whereIn('customer_invoice_id', chainRowIDs).orderBy('created_at', 'asc');
   // Retainers active during the statement window — THIS customer's only (the
   // date-window query is account-wide).
   const invoiceRetainers = (await retainersService.getRetainersBetweenDates(db, accountID, start_date, end_date)).filter(retainer => Number(retainer.customer_id) === Number(customer_id));
   // Read in the invoice's own billing business (scope.run), not every business of the client.
   const customerOutstandingInvoices = await invoiceService.getOutstandingInvoicesForInvoice(db, accountID, invoiceDetails);
   const invoiceOutstandingInvoices = sentHistory.issue?.payload?.outstandingInvoices?.outstandingInvoiceRecords || customerOutstandingInvoices[customer_id];

   if (sentHistory.issue) {
      const members = await db('invoice_statement_members').where({ account_id: Number(accountID), invoice_id: Number(chainRootID) });
      const payload = sentHistory.issue.payload;
      const displayed = { customer_transactions: payload.transactions?.allTransactionRecords, customer_payments: payload.payments?.allPaymentRecords,
         customer_writeoffs: payload.writeOffs ? [...new Map([...(payload.writeOffs.allWriteOffRecords || []), ...(payload.writeOffs.writeOffRecords || [])].map(r => [r.writeoff_id,r])).values()] : undefined, customer_retainers_and_prepayments: payload.retainers?.retainerRecords };
      const snapshots = table => (displayed[table] || members.filter(m => m.table_name === table).map(m => m.snapshot))
         .map(row => ({ ...row, sent_locked: true, locked_invoice_number: sentHistory.locked_invoice_number }));
      invoiceTransactions.splice(0, invoiceTransactions.length, ...snapshots('customer_transactions'));
      invoicePayments.splice(0, invoicePayments.length, ...snapshots('customer_payments'));
      invoiceWriteoffs.splice(0, invoiceWriteoffs.length, ...snapshots('customer_writeoffs'));
      invoiceRetainers.splice(0, invoiceRetainers.length, ...snapshots('customer_retainers_and_prepayments'));
   }
   // create grid objects
   const invoiceTransactionsData = {
      invoiceTransactions,
      grid: createGrid(invoiceTransactions)
   };

   const invoicePaymentsData = {
      invoicePayments,
      grid: createGrid(invoicePayments)
   };

   const invoiceWriteoffsData = {
      invoiceWriteoffs,
      grid: createGrid(invoiceWriteoffs)
   };

   const invoiceRetainersData = {
      events: sentHistory.issue?.payload?.retainers?.events || [],
      invoiceRetainers,
      grid: createGrid(invoiceRetainers),
      treeGrid: generateTreeGridData(invoiceRetainers, 'retainer_id', 'parent_retainer_id')
   };

   const invoiceOutstandingInvoicesData = {
      invoiceOutstandingInvoices,
      grid: createGrid(invoiceOutstandingInvoices),
      treeGrid: generateTreeGridData(invoiceOutstandingInvoices, 'customer_invoice_id', 'parent_invoice_id')
   };

   res.send({
      invoiceDetails,
      sentHistory,
      invoiceTransactionsData,
      invoicePaymentsData,
      invoiceWriteoffsData,
      invoiceRetainersData,
      invoiceOutstandingInvoicesData,
      message: 'Successfully retrieved invoice details.',
      status: 200
   });
});

module.exports = invoiceRouter;

// Paginated invoices list
invoiceRouter.route('/getInvoicesPaginated/:accountID/:userID').get(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   const { search = '' } = req.query;

   try {
      const { page, limit, offset } = getPaginationParams({
         page: req.query.page || 1,
         limit: req.query.limit || 20
      });

      const { invoices, totalCount } = await invoiceService.getInvoicesPaginated(db, accountID, {
         limit,
         offset,
         searchTerm: typeof search === 'string' ? search.trim() : ''
      });

      const grid = createGrid(invoices);
      const pagination = getPaginationMetadata(totalCount, page, limit);

      return res.status(200).send({
         invoicesList: {
            activeInvoiceData: {
               activeInvoices: invoices,
               grid,
               pagination,
               searchTerm: typeof search === 'string' ? search.trim() : ''
            }
         },
         message: 'Successfully retrieved invoices.',
         status: 200
      });
   } catch (error) {
      if (sendDatabaseError(error, req, res)) return;
      console.error('Error fetching paginated invoices:', error);
      const isPaginationError = error.message && error.message.includes('Invalid pagination');
      const statusCode = isPaginationError ? 400 : 500;
      res.status(statusCode).send({
         message: error.message || 'An error occurred while retrieving invoices.',
         status: statusCode
      });
   }
});

// Audited exception workflow. The account param guard and mount role middleware
// run before these handlers. URL userID is never used as the audit actor.
const exceptions = require('./invoiceExceptions');
const exceptionFailure = 'Invoice operation failed. No changes were committed; retry after checking the service.';
const exceptionHandler = fn => async (req, res) => {
   try {
      const args = { accountId: Number(req.params.accountID), invoiceId: exceptions.id(req.params.invoiceID, 'invoice ID'), actor: Number(req.user.user_id), body: req.body };
      if (req.params.exceptionID) args.exceptionId = exceptions.id(req.params.exceptionID, 'exception ID');
      const result = await fn(req.app.get('db'), args, req);
      return res.status(200).send({ ...result, status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res, { 500: exceptionFailure })) return;
      const status = err.statusCode || (err.code === 'P0409' ? 409 : 500);
      return res.status(status).send({ status, message: status === 500 ? exceptionFailure : err.message, code: err.code });
   }
};
invoiceRouter.get('/:invoiceID/history/:accountID/:userID', exceptionHandler((db, a) => exceptions.readHistory(db, a.accountId, a.invoiceId)));
invoiceRouter.post('/:invoiceID/exceptions/:accountID/:userID', require('../auth/jwt-auth').requireAdmin,jsonParser, exceptionHandler(exceptions.flag));
invoiceRouter.post('/:invoiceID/exceptions/:exceptionID/reverse/:accountID/:userID', require('../auth/jwt-auth').requireAdmin,jsonParser, exceptionHandler((db, a) => exceptions.transition(db, { ...a, action: 'reverse' })));
invoiceRouter.post('/:invoiceID/exceptions/:exceptionID/resolve/:accountID/:userID', require('../auth/jwt-auth').requireAdmin,jsonParser, exceptionHandler((db, a) => exceptions.transition(db, { ...a, action: a.body?.action })));
