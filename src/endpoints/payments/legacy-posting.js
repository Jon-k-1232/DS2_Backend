'use strict';
const { withTransaction, ruleError } = require('./ledger-helpers');
const { actionContext } = require('../../utils/ledgerAction');
const receipts = require('./receipts-service');
const business = require('../billingEntities/entity-context');

function post(db, req, kind, input, customerId, fn) {
   const accountId = Number(req.params.accountID), actorId = Number(req.user.user_id);
   const key = req.get?.('Idempotency-Key') ?? req.body.idempotencyKey ?? req.body[kind]?.idempotencyKey;
   const reason = kind === 'payment' ? 'Manual payment entry' : 'Manual write-off entry';
   if (key == null) return withTransaction(db, async trx => {
      await actionContext(trx, actorId, reason);
      return fn(trx);
   });
   if (typeof key !== 'string') throw ruleError('Idempotency-Key must be a UUID.', 400);
   const entityId = business.current();
   return receipts.write(db, { accountId, actorId, key, body: { input, entityId, reason } },
      'legacy_' + kind.toLowerCase(), { accountId, customerId, entityId }, fn);
}
module.exports = { post };
