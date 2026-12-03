'use strict';
const { sendDatabaseError } = require('../../serverResponses/errors');
const router = require('express').Router();
const { enforceAccountId } = require('../auth/account-scope');
const { isAdmin, requireAdmin, requireManagerOrAdmin } = require('../auth/jwt-auth');
const { id } = require('../../utils/ledgerAction');
const { ruleError } = require('../payments/ledger-helpers');
const service = require('./billingRules-service');

router.param('accountID', enforceAccountId);

const route = fn => async (req, res) => {
   try {
      const db = req.app.get('db');
      const accountId = id(req.params.accountID);
      const userId = id(req.params.userID);
      if (userId !== req.user.user_id && !await db('users').where({ account_id: accountId, user_id: userId }).first()) {
         throw ruleError('User not found in this account.', 404);
      }
      res.send(await fn(db, accountId, req));
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      const status = ({ P0400: 400, P0403: 403, P0404: 404, P0409: 409 })[err.code] || err.statusCode || 500;
      res.status(status).send({ status, message: status === 500 ? 'Unable to complete billing rule request.' : err.message });
   }
};
router.get('/:accountID/:userID', requireManagerOrAdmin, route((db, accountId, req) =>
   db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return service.list(trx, accountId, req.query.entityId, { includeIncrement: isAdmin(req.user) });
   })));
router.post('/recheck/:accountID/:userID', requireAdmin, route((db, accountId, req) =>
   require('./recheck')(db, accountId, req.user.user_id, req.body || {})));
const put = (path, update) => router.put(path, requireAdmin, route((db, accountId, req) =>
   update(db, accountId, req.user.user_id, req.body || {})));
put('/:accountID/:userID', service.updateRule);
put('/entity/:accountID/:userID', service.updateEntity);
put('/category/:accountID/:userID', service.updateCategory);
module.exports = router;
