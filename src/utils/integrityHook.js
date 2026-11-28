'use strict';
// Dependency-free hook the central financial write helpers call (lockCustomerLedger and
// the finalize commit). It lives in utils so ledger-helpers can use it without a require
// cycle; the real work (accountAudit/integrity) is loaded lazily, only after a commit.
const { storage } = require('./auditContext');
const tracker = require('./integrityTracker');

const queueLater = (accountId, customerId, db, entityIds) => {
   try { require('../endpoints/accountAudit/integrity/integrity-checks').queueClientCheck(accountId, customerId, db, entityIds); }
   catch (error) { console.error('[integrity] could not queue a check:', error.message); }
};

// Scopes that survive the OUTER commit of a tracked transaction (utils/integrityTracker) are queued here.
tracker.setSink(scopes => { for (const s of scopes) queueLater(s.accountId, s.customerId, null, s.entityIds); });

// The connection a knex transaction handle is running on, when it can be told.
const connectionOf = trx => {
   try {
      if (trx && trx.client && trx.client.connection) return trx.client.connection;
      // Otherwise the connection this context's last transaction query used, for a real transaction handle only.
      return trx && trx.isTransaction ? (storage.getStore() || {}).integrityConnection || null : null;
   }
   catch (_) { return null; }
};

/**
 * Record, INSIDE a financial transaction, that this client's books changed (in the business the
 * request is scoped to, when there is one). Nothing runs here: the scope is registered on the
 * transaction's own connection and handed to the queue only when the OUTER transaction commits;
 * a rollback, or a rolled-back savepoint, discards it (see utils/integrityTracker).
 *
 * Only when no transaction can be tracked (a handle that is not a knex transaction) does the
 * request's successful response arm the check instead (afterResponse below).
 * Synchronous, cheap, and never throws, so it cannot slow or break a save.
 */
function noteFinancialWrite(trx, accountId, customerId, businessIds = []) {
   try {
      const a = Number(accountId), c = Number(customerId);
      if (!Number.isInteger(a) || !Number.isInteger(c) || a <= 0 || c <= 0) return;
      const store = storage.getStore();
      const entityId = store && store.billingEntityId != null ? Number(store.billingEntityId) : null;
      // Cross-business writes (credit transfers, split opening balances) run unscoped: they name their businesses.
      const named = (businessIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
      if (tracker.note(connectionOf(trx), { accountId: a, customerId: c, entityId, entityIds: named })) return;
      if (store) {
         const touched = store.integrityTouched || (store.integrityTouched = new Map());
         const existing = touched.get(`${a}:${c}`);
         const entityIds = new Set([...(existing ? existing.entityIds : []), ...(entityId == null ? [] : [entityId]), ...named]);
         touched.set(`${a}:${c}`, { accountId: a, customerId: c, entityIds });
      }
   } catch (_) { /* a hook must never break a save */ }
}

/** Express middleware: after a successful non-GET response, arm checks for clients written through an untracked handle. */
function afterResponse(req, res, next) {
   if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
   // Created up front and shared by reference: the billing-entity middleware copies the
   // store with a spread, so a Map made later would be invisible to this handler.
   const store = storage.getStore();
   const touched = store ? (store.integrityTouched = store.integrityTouched || new Map()) : null;
   res.on('finish', () => {
      try {
         if (!touched || !touched.size || res.statusCode >= 400) return;
         for (const t of touched.values()) queueLater(t.accountId, t.customerId, req.app && req.app.get && req.app.get('db'), [...t.entityIds]);
      } catch (_) { /* never throw into the request */ }
   });
   next();
}

module.exports = { noteFinancialWrite, afterResponse };
