const { readHandler, checkCancelled } = require('../../utils/readCancellation');
const { sendDatabaseError } = require('../../serverResponses/errors');
const { positiveInteger } = require('../../utils/requestValidation');
const express = require('express');
const { clientSafeMessage } = require('../../utils/clientError');
const jsonParser = express.json();
const { enforceAccountId } = require('../auth/account-scope');
const accountAuditRouter = express.Router();
accountAuditRouter.param('accountID', enforceAccountId);

const { requireAuth, requireSuperAdmin } = require('../auth/jwt-auth');
const accountAuditService = require('./account-audit-service');
const { auditSteps } = require('./account-audit-logic');
const { runBatches } = require('../../utils/cooperative');
const { heavyReports } = require('../../utils/heavyGate');
const { generateAuditNarrative } = require('./account-audit-narrative');
const { buildAuditPdf } = require('./account-audit-pdf');
const { putObject, getObject } = require('../../utils/s3');
const { fetchInitialQueryItems } = require('../invoice/createInvoice/createInvoiceQueries');
const { calculateInvoices } = require('../invoice/createInvoice/invoiceCalculations/calculateInvoices');

// Call the app's own balance engine for one customer. This is the canonical
// "what would the app invoice this customer right now" number — the same
// formula that drives the invoice eligibility screen. Returns null on
// failure so a transient app-side error never aborts an audit.
const computeAppBalance = async (db, accountId, customerId) => {
   const scope=require('../billingEntities/entity-context');
   if(require('../../utils/auditContext').storage.getStore()?.billingScope && !scope.current()){
      const results=[];for(const e of await scope.entities(db,accountId))results.push(await scope.run(e.billing_entity_id,()=>computeAppBalance(db,accountId,customerId)));
      return Object.fromEntries(Object.keys(results[0] || {}).map(k=>[k,Math.round(results.reduce((n,r)=>n+Number(r?.[k] || 0),0)*100)/100]));
   }
   const invoicesToCreateMap = { [customerId]: { customer_id: customerId, showWriteOffs: false } };
   const invoicesToCreate = [invoicesToCreateMap[customerId]];
   const invoiceQueryData = await fetchInitialQueryItems(db, invoicesToCreateMap, accountId);
   const r = calculateInvoices(invoicesToCreate, invoiceQueryData);
   if (!r || !r.length) return null;
   return {
      invoiceTotal: Number(r[0].preCreditInvoiceTotal ?? r[0].invoiceTotal),
      proposedStatementTotal: Number(r[0].invoiceTotal),
      heldCreditAvailable: Number(r[0].heldCreditAvailable || 0),
      heldCreditApplied: Number(r[0].heldCreditApplied || 0),
      outstandingInvoiceTotal: Number(r[0].outstandingInvoices?.outstandingInvoiceTotal || 0),
      transactionsTotal: Number(r[0].transactions?.transactionsTotal || 0),
      paymentTotal: Number(r[0].payments?.paymentTotal || 0),
      writeOffTotal: Number(r[0].writeOffs?.writeOffTotal || 0),
      retainerTotal: Number(r[0].retainers?.retainerTotal || 0)
   };
};

// Explain this account (Manager and up) and the integrity-flag endpoints (acknowledge: Admin)
// carry their own role checks, so they are registered BEFORE the super-admin gate below.
accountAuditRouter.use(requireAuth, require('./explain/explain-router'));

accountAuditRouter.use(requireAuth, requireSuperAdmin);

// GET /accountAudit/whoami — lets the frontend confirm access
accountAuditRouter.get('/whoami/:accountID/:userID', (req, res) => {
   res.send({
      status: 200,
      auditor: {
         user_id: req.user.user_id,
         display_name: req.user.display_name,
         access_level: req.user.access_level
      }
   });
});

// GET /accountAudit/customers/:accountID/:userID?page=1&limit=25&search=foo&filter=billing_ready|needs_audit
accountAuditRouter.get('/customers/:accountID/:userID', readHandler(async (req, res) => {
   const db = req.app.get('db');
   try {
      const accountId = Number(req.params.accountID);
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 25));
      const offset = (page - 1) * limit;
      const search = (req.query.search || '').toString();
      if (req.query.filter === 'ar_60') {
         return res.status(400).send({ status: 400, message: 'ar_60 is not supported. Use the Accounts Receivable aging report.' });
      }
      const filter = ['billing_ready', 'needs_audit', 'matched', 'mismatched'].includes(req.query.filter)
         ? req.query.filter
         : null;
      const SORTABLE = ['customer_id', 'display_name', 'last_audit_at', 'last_audit_balance', 'last_app_invoice_total', 'last_balance_difference'];
      const sort = SORTABLE.includes(req.query.sort) ? req.query.sort : null;
      const direction = String(req.query.direction || '').toLowerCase() === 'desc' ? 'desc' : 'asc';

      const isTrue = v => v === 'true' || v === '1' || v === true;
      const hideZeroAppBalance = isTrue(req.query.hideZeroAppBalance);

      const { totalCount, rows } = await accountAuditService.getAuditableCustomers(db, accountId, {
         search,
         limit,
         offset,
         filter,
         sort,
         direction,
         hideZeroAppBalance
      });

      checkCancelled();
      res.send({
         status: 200,
         customers: rows.map(r => {
            const auditBal = r.last_audit_balance == null ? null : Number(r.last_audit_balance);
            const appBal = r.last_app_invoice_total == null ? null : Number(r.last_app_invoice_total);
            const diff = auditBal != null && appBal != null ? Math.round((auditBal - appBal) * 100) / 100 : null;
            return {
               customer_id: r.customer_id,
               display_name: r.display_name || r.customer_name || r.business_name,
               business_name: r.business_name,
               is_commercial: !!r.is_commercial_customer,
               last_audit_at: r.last_audit_at,
               last_audit_id: r.last_audit_id,
               last_audit_balance: auditBal,
               last_app_invoice_total: appBal,
               last_balance_difference: diff,
               last_discrepancy_count: r.last_discrepancy_count == null ? null : Number(r.last_discrepancy_count)
            };
         }),
         pagination: {
            page,
            limit,
            totalCount,
            totalPages: Math.max(1, Math.ceil(totalCount / limit))
         }
      });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.error('Account audit list error:', err);
      res.status(500).send({ message: clientSafeMessage(err, 'Error listing customers.'), status: 500 });
   }
}));

// ── In-process job store ───────────────────────────────────────────────────────
// Jobs live in memory for up to 2 hours.  A Map is sufficient for a single-node
// ECS task; swap for Redis/SQS if you ever run multiple tasks.
const auditJobs = new Map();
const auditFailure = 'Unable to complete the audit.';

const makeJobId = () => `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const cleanupJob = jobId => setTimeout(() => auditJobs.delete(jobId), 2 * 60 * 60 * 1000);

// Processes the batch in the background after the HTTP response has been sent.
async function runAuditBatch(db, accountId, ids, notes, auditUser, jobId) {
   const job = auditJobs.get(jobId);
   if (!job) return;

   for (const customerId of ids) {
      try {
         // Read the raw ledger AND the engine's balance from ONE repeatable-read
         // snapshot. Independent reads let a payment posted between the invoice
         // query and the engine read manufacture a discrepancy (audit $400 vs
         // app $350) that no ledger state ever had. The transaction is read-only
         // and released before the narrative / PDF / persistence work.
         // The read and the computation share the per-process heavy-report gate with Explain (utils/heavyGate). A
         // background job has no HTTP caller to answer, so it waits for a slot without the 20 s cap.
         const snapshot = await heavyReports.run(() => db.transaction(async readTrx => {
            await readTrx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
            const customer = await accountAuditService.getCustomer(readTrx, accountId, customerId);
            if (!customer) return null;
            const [invoices, payments, writeoffs, transactions, retainers, retainerEvents] = await Promise.all([
               accountAuditService.getInvoices(readTrx, accountId, customerId),
               accountAuditService.getPayments(readTrx, accountId, customerId),
               accountAuditService.getWriteoffs(readTrx, accountId, customerId),
               accountAuditService.getTransactions(readTrx, accountId, customerId),
               accountAuditService.getRetainers(readTrx, accountId, customerId),
               accountAuditService.getRetainerEvents(readTrx, accountId, customerId)
            ]);
            const corrections=await accountAuditService.getCorrections(readTrx,accountId,customerId);
            // Driven in time-budgeted batches so a large ledger yields to other requests instead of blocking the loop.
            const result = await runBatches(auditSteps({ customer, invoices, payments, writeoffs, transactions, retainers, retainerEvents,corrections }));
            let appBalance = null;
            let appBalanceError = null;
            try {
               // A savepoint keeps the read transaction usable if an engine query fails.
               appBalance = await readTrx.transaction(sp => computeAppBalance(sp, accountId, customerId));
            } catch (e) {
               appBalanceError = (e.message || String(e)).slice(0, 500);
               console.warn(`[audit-job] app balance failed for ${customerId}:`, e);
            }
            result.receivables=await require('../payments/receivables-report').read(readTrx,accountId,customerId);
            result.totals.held_receipt_credit=result.receivables.held_receipt_credit;
            result.totals.proposed_credit_use=appBalance?.heldCreditApplied || 0;
            result.totals.proposed_statement_total=appBalance?.proposedStatementTotal ?? result.totals.audit_balance;
            return { result, appBalance, appBalanceError };
         }), { maxWaitMs: Infinity });
         if (!snapshot) {
            job.results.push({ customer_id: customerId, status: 'failed', error: 'Customer not found.' });
            job.done++;
            continue;
         }
         const { result, appBalance, appBalanceError } = snapshot;

         let narrative = null;
         try {
            narrative = await generateAuditNarrative({ auditResult: result, accountId, userId: auditUser.user_id, db });
         } catch (e) {
            console.warn(`[audit-job] narrative skipped for ${customerId}: ${e.message}`);
         }

         const auditRow = {
            account_id: accountId,
            customer_id: customerId,
            run_by_user_id: auditUser.user_id,
            run_by_display_name: auditUser.display_name,
            status: 'completed',
            total_invoiced: result.totals.total_invoiced,
            total_paid: result.totals.total_paid,
            total_transactions: result.totals.total_transactions,
            total_writeoffs: result.totals.total_writeoffs,
            outstanding_invoices: result.totals.outstanding_invoices,
            unbilled_billable: result.totals.unbilled_billable,
            unbilled_payments: result.totals.unbilled_payments,
            unbilled_writeoffs: result.totals.unbilled_writeoffs,
            audit_balance: result.totals.audit_balance,
            strict_ledger_balance: result.totals.strict_ledger_balance,
            discrepancy_count: result.discrepancies.length,
            discrepancies: JSON.stringify(result.discrepancies),
            ledger: JSON.stringify(result.ledger),
            summary: JSON.stringify({
               customer: result.customer,
               totals: result.totals,
               invoice_breakdown: result.invoice_breakdown,
               retainers: result.retainers,
               receivables: result.receivables,
               methodology: result.methodology,
               generated_at: result.generated_at
            }),
            notes: notes || null,
            app_invoice_total: appBalance ? appBalance.invoiceTotal : null,
            app_balance_error: appBalanceError,
            narrative: narrative?.narrative || null,
            narrative_findings: narrative ? JSON.stringify(narrative.findings) : null,
            narrative_actions: narrative ? JSON.stringify(narrative.actions) : null,
            narrative_model: narrative?.model || null,
            narrative_cost_usd: narrative?.cost ?? null,
            narrative_request_id: narrative?.requestId || null
         };

         const [saved] = await accountAuditService.insertAudit(db, auditRow);

         try {
            const summaryObj = JSON.parse(auditRow.summary);
            const pdfBuffer = await buildAuditPdf({
               audit: {
                  audit_id: saved.audit_id,
                  created_at: saved.created_at,
                  run_by_display_name: saved.run_by_display_name,
                  narrative: saved.narrative,
                  narrative_findings: narrative?.findings || [],
                  narrative_actions: narrative?.actions || [],
                  discrepancies: result.discrepancies,
                  ledger: result.ledger
               },
               summary: summaryObj
            });
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const s3Key = `account_audits/${accountId}/${customerId}/audit-${saved.audit_id}-${ts}.pdf`;
            await putObject(s3Key, pdfBuffer, 'application/pdf', {
               auditid: String(saved.audit_id),
               customerid: String(customerId)
            });
            await db('account_audits')
               .where({ audit_id: saved.audit_id })
               .update({ pdf_s3_key: s3Key, pdf_generated_at: db.fn.now() });
            saved.pdf_s3_key = s3Key;
         } catch (e) {
            console.warn(`[audit-job] PDF/S3 skipped for audit ${saved.audit_id}: ${e.message}`);
         }

         job.results.push({
            customer_id: customerId,
            status: 'completed',
            audit_id: saved.audit_id,
            audit_balance: Number(saved.audit_balance),
            app_invoice_total: appBalance ? appBalance.invoiceTotal : null,
            balance_difference: appBalance ? Number(saved.audit_balance) - appBalance.invoiceTotal : null,
            strict_ledger_balance: Number(saved.strict_ledger_balance),
            discrepancy_count: saved.discrepancy_count,
            pdf_available: !!saved.pdf_s3_key,
            narrative_available: !!saved.narrative,
            created_at: saved.created_at
         });
      } catch (err) {
         console.error(`[audit-job] customer ${customerId} failed:`, err);
         const diagnostic = (err.message || String(err)).slice(0, 1000);
         try {
            const [saved] = await accountAuditService.insertAudit(db, {
               account_id: accountId,
               customer_id: customerId,
               run_by_user_id: auditUser.user_id,
               run_by_display_name: auditUser.display_name,
               status: 'failed',
               error_message: diagnostic
            });
            job.results.push({ customer_id: customerId, status: 'failed', audit_id: saved.audit_id, error: diagnostic });
         } catch (saveError) {
            console.error(`[audit-job] failed to store audit for ${customerId}:`, saveError);
            job.results.push({ customer_id: customerId, status: 'failed', error: diagnostic });
         }
      }
      job.done++;
   }

   job.status = 'complete';
   job.completedAt = new Date().toISOString();
   cleanupJob(jobId);
}

// POST /accountAudit/run/:accountID/:userID  body: { customer_ids: [int], notes? }
// Returns immediately with a job_id — poll GET /accountAudit/job/:jobId for progress.
accountAuditRouter.post('/run/:accountID/:userID', jsonParser, async (req, res) => {
   const db = req.app.get('db');
   try {
      const accountId = Number(req.params.accountID);
      const { customer_ids = [], notes = null } = req.body || {};
      if (!Array.isArray(customer_ids) || customer_ids.length === 0) {
         return res.status(400).send({ message: 'No customers selected.', status: 400 });
      }
      if (customer_ids.length > 200) {
         return res.status(400).send({ message: 'Limit 200 customers per batch.', status: 400 });
      }
      const ids = customer_ids.map(Number).filter(n => Number.isFinite(n));

      // Register the job and return immediately — processing continues in the background.
      const jobId = makeJobId();
      auditJobs.set(jobId, {
         jobId,
         // Jobs are tenant-scoped: the poll route refuses ids from other accounts.
         accountId,
         status: 'processing',
         total: ids.length,
         done: 0,
         results: [],
         createdAt: new Date().toISOString(),
         completedAt: null
      });

      // Fire-and-forget — the loop runs after this response is sent.
      runAuditBatch(db, accountId, ids, notes, req.user, jobId).catch(err => {
         console.error('[audit-job] fatal background error:', err);
         const job = auditJobs.get(jobId);
         if (job) { job.status = 'failed'; job.error = (err.message || String(err)).slice(0, 1000); job.completedAt = new Date().toISOString(); }
         cleanupJob(jobId);
      });

      res.send({ status: 200, job_id: jobId, total: ids.length });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.error('Account audit run error:', err);
      res.status(500).send({ message: clientSafeMessage(err, 'Error running audits.'), status: 500 });
   }
});

// GET /accountAudit/job/:jobId/:accountID/:userID — poll batch job progress
accountAuditRouter.get('/job/:jobId/:accountID/:userID', (req, res) => {
   const job = auditJobs.get(req.params.jobId);
   // Same 404 for "unknown" and "another tenant's job" so ids cannot be probed.
   if (!job || Number(job.accountId) !== Number(req.params.accountID)) return res.status(404).send({ message: 'Job not found or expired.', status: 404 });
   res.send({
      status: 200,
      job_id: job.jobId,
      processing_status: job.status,
      total: job.total,
      done: job.done,
      results: job.results.map(result => result.status === 'failed' && result.error !== 'Customer not found.'
         ? { ...result, error: auditFailure } : result),
      created_at: job.createdAt,
      completed_at: job.completedAt,
      error: job.error ? auditFailure : null
   });
});

// GET /accountAudit/audit/:auditID/:accountID/:userID  — full detail incl. ledger + discrepancies
accountAuditRouter.get('/audit/:auditID/:accountID/:userID', async (req, res) => {
   const db = req.app.get('db');
   try {
      const accountId = Number(req.params.accountID);
      const auditId = Number(req.params.auditID);
      const audit = await accountAuditService.getAuditById(db, accountId, auditId);
      if (!audit) return res.status(404).send({ message: 'Audit not found.', status: 404 });

      const parse = v => (v == null ? null : (typeof v === 'string' ? JSON.parse(v) : v));
      res.send({
         status: 200,
         audit: {
            ...audit,
            error_message: audit.error_message ? auditFailure : audit.error_message,
            app_balance_error: audit.app_balance_error ? 'Unable to calculate the app balance.' : audit.app_balance_error,
            total_invoiced: Number(audit.total_invoiced),
            total_paid: Number(audit.total_paid),
            total_transactions: Number(audit.total_transactions),
            total_writeoffs: Number(audit.total_writeoffs),
            outstanding_invoices: Number(audit.outstanding_invoices),
            unbilled_billable: Number(audit.unbilled_billable),
            unbilled_payments: Number(audit.unbilled_payments),
            unbilled_writeoffs: Number(audit.unbilled_writeoffs),
            audit_balance: Number(audit.audit_balance),
            strict_ledger_balance: Number(audit.strict_ledger_balance),
            app_invoice_total: audit.app_invoice_total == null ? null : Number(audit.app_invoice_total),
            balance_difference:
               audit.app_invoice_total == null
                  ? null
                  : Math.round((Number(audit.audit_balance) - Number(audit.app_invoice_total)) * 100) / 100,
            narrative_cost_usd: audit.narrative_cost_usd == null ? null : Number(audit.narrative_cost_usd),
            discrepancies: parse(audit.discrepancies),
            ledger: parse(audit.ledger),
            summary: parse(audit.summary),
            narrative_findings: parse(audit.narrative_findings) || [],
            narrative_actions: parse(audit.narrative_actions) || []
         }
      });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.error('Account audit detail error:', err);
      res.status(500).send({ message: clientSafeMessage(err, 'Error fetching audit.'), status: 500 });
   }
});

// GET /accountAudit/audit/:auditID/pdf/:accountID/:userID — stream the saved PDF (or rebuild on the fly)
accountAuditRouter.get('/audit/:auditID/pdf/:accountID/:userID', async (req, res) => {
   const db = req.app.get('db');
   try {
      const accountId = Number(req.params.accountID);
      const auditId = Number(req.params.auditID);
      const audit = await accountAuditService.getAuditById(db, accountId, auditId);
      if (!audit) return res.status(404).send({ message: 'Audit not found.', status: 404 });

      const sendPdf = body => {
         res.setHeader('Content-Type', 'application/pdf');
         res.setHeader('Content-Disposition', `inline; filename="audit-${auditId}.pdf"`);
         return res.end(body);
      };

      if (audit.pdf_s3_key) {
         try {
            const { body } = await getObject(audit.pdf_s3_key);
            return sendPdf(body);
         } catch (e) {
            console.warn(`[audit] S3 fetch failed for ${audit.pdf_s3_key}, rebuilding: ${e.message}`);
         }
      }

      // Fallback: rebuild on the fly so the user always gets something. Rendering a large ledger is heavy, so the
      // rebuild shares the heavy-report gate (503 with Retry-After when no slot frees within 20 s).
      const parse = v => (v == null ? null : (typeof v === 'string' ? JSON.parse(v) : v));
      const pdf = await heavyReports.run(() => buildAuditPdf({
         audit: {
            audit_id: audit.audit_id,
            created_at: audit.created_at,
            run_by_display_name: audit.run_by_display_name,
            narrative: audit.narrative,
            narrative_findings: parse(audit.narrative_findings) || [],
            narrative_actions: parse(audit.narrative_actions) || [],
            discrepancies: parse(audit.discrepancies) || [],
            ledger: parse(audit.ledger) || []
         },
         summary: parse(audit.summary) || {}
      }));
      return sendPdf(pdf);
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      if (err.statusCode === 503) {
         res.set('Retry-After', String(err.retryAfter || 5));
         return res.status(503).send({ message: err.message, status: 503 });
      }
      console.error('Account audit pdf error:', err);
      res.status(500).send({ message: clientSafeMessage(err, 'Error returning PDF.'), status: 500 });
   }
});

// GET /accountAudit/customer/:customerID/:accountID/:userID — list audits for a customer (no ledger payload)
accountAuditRouter.get('/customer/:customerID/:accountID/:userID', async (req, res) => {
   const db = req.app.get('db');
   try {
      const accountId = Number(req.params.accountID);
      if (!positiveInteger(req.params.customerID)) return res.status(400).send({ status: 400, message: 'Invalid client ID.' });
      const customerId = Number(req.params.customerID);
      if (!await accountAuditService.getCustomer(db, accountId, customerId)) {
         return res.status(404).send({ status: 404, message: 'Client not found for this account.' });
      }
      const audits = await accountAuditService.getAuditsForCustomer(db, accountId, customerId);
      res.send({
         status: 200,
         audits: audits.map(a => ({
            audit_id: a.audit_id,
            created_at: a.created_at,
            run_by_display_name: a.run_by_display_name,
            status: a.status,
            audit_balance: Number(a.audit_balance),
            app_invoice_total: a.app_invoice_total == null ? null : Number(a.app_invoice_total),
            balance_difference:
               a.app_invoice_total == null
                  ? null
                  : Math.round((Number(a.audit_balance) - Number(a.app_invoice_total)) * 100) / 100,
            strict_ledger_balance: Number(a.strict_ledger_balance),
            outstanding_invoices: Number(a.outstanding_invoices),
            unbilled_billable: Number(a.unbilled_billable),
            unbilled_writeoffs: Number(a.unbilled_writeoffs),
            total_invoiced: Number(a.total_invoiced),
            total_paid: Number(a.total_paid),
            total_writeoffs: Number(a.total_writeoffs),
            discrepancy_count: a.discrepancy_count,
            notes: a.notes,
            narrative: a.narrative,
            pdf_available: !!a.pdf_s3_key,
            error_message: a.error_message ? auditFailure : a.error_message
         }))
      });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.error('Account audit customer-list error:', err);
      res.status(500).send({ message: clientSafeMessage(err, 'Error fetching customer audits.'), status: 500 });
   }
});

module.exports = accountAuditRouter;
