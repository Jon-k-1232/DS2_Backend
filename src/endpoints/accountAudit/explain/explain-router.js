'use strict';
const { readHandler, checkCancelled } = require('../../../utils/readCancellation');
const { sendDatabaseError } = require('../../../serverResponses/errors');
// Explain this account (Manager and up, read-only) and the domino guard's flag endpoints.
// Mounted by account-audit-router BEFORE its super-admin gate: these routes carry their own roles.
const express = require('express');
const router = express.Router();
const { enforceAccountId } = require('../../auth/account-scope');
const { requireManagerOrAdmin, requireAdmin } = require('../../auth/jwt-auth');
const { id } = require('../../../utils/ledgerAction');
const explainService = require('./explain-service');
const flags = require('../integrity/integrity-flags');
const { workPeriod } = require('../../invoice/workPeriod');
const { billingDateToday } = require('../../invoice/billingDate');
const { heavyReports } = require('../../../utils/heavyGate');

router.param('accountID', enforceAccountId);

const handle = (action, fn) => async (req, res) => {
   try {
      return res.status(200).send({ status: 200, ...await fn(req.app.get('db'), Number(req.params.accountID), req) });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      const status = err.statusCode || (err.code === 'P0409' ? 409 : 500);
      if (status === 503 && err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      if (status === 500) console.error(`[accountAudit] ${action} failed:`, err);
      return res.status(status).send({ status, message: status === 500 ? `Unable to ${action}. Please retry.` : err.message });
   }
};
const entityOf = req => {
   const v = req.query.entityId;
   return v == null || v === '' || v === 'all' ? null : id(v);
};

// GET /accountAudit/explain/:customerID/:accountID/:userID?entityId=&workThroughDate=
// workThroughDate is the Create invoices grid's cutoff, validated exactly as the grid validates it (400 when
// invalid or after the billing date), so Explain prices the same period as the grid it was opened from.
// At most two heavy reports run at once per process (utils/heavyGate); a request not started within 20 s answers
// 503 with Retry-After. Invalid input is refused before queueing.
router.get('/explain/:customerID/:accountID/:userID', requireManagerOrAdmin, readHandler(handle('explain this account', async (db, accountId, req) => {
   const period = workPeriod(req.query.workThroughDate === '' ? undefined : req.query.workThroughDate, billingDateToday());
   const customerId = id(req.params.customerID), entityId = entityOf(req);
   // The acknowledgement link names the authenticated requester, as the acknowledge handler records it, not the URL's userID.
   // A client that disconnects while queued leaves the queue at once (the gate watches req.signal); the re-check
   // covers a disconnect between being promoted and starting, before the service opens its transaction.
   const body = await heavyReports.run(() => {
      checkCancelled(req.signal);
      return explainService.explain(db, accountId, customerId, { entityId, period, userId: req.user ? Number(req.user.user_id) : null });
   }, { signal: req.signal });
   delete body.status;
   return body;
})));

// GET /accountAudit/flags/:accountID/:userID?customerId=  (open flags, small payload)
router.get('/flags/:accountID/:userID', requireManagerOrAdmin, handle('list integrity flags', async (db, accountId, req) => {
   const customerIds = req.query.customerId ? String(req.query.customerId).split(',').map(id) : [];
   const rows = customerIds.length ? await flags.listOpen(db, accountId, customerIds, entityOf(req)) : [];
   return { flags: rows.map(f => ({ flagId: f.flag_id, customerId: f.customer_id, entityId: f.billing_entity_id, code: f.code, detail: f.detail, detectedAt: f.detected_at })) };
}));

// POST /accountAudit/flags/:flagId/acknowledge/:accountID/:userID   body: { reason } (3-500 characters)
router.post('/flags/:flagId/acknowledge/:accountID/:userID', requireAdmin, express.json(), handle('acknowledge the flag', async (db, accountId, req) => {
   const saved = await flags.acknowledge(db, { accountId, flagId: req.params.flagId, userId: req.user.user_id, reason: (req.body || {}).reason });
   return { flag: { flagId: saved.flag_id, customerId: saved.customer_id, entityId: saved.billing_entity_id, code: saved.code,
      resolvedAt: saved.resolved_at, resolvedByUserId: saved.resolved_by_user_id, resolutionReason: saved.resolution_reason } };
}));

module.exports = router;
