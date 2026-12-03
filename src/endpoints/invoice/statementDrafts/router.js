'use strict';
const { sendDatabaseError } = require('../../../serverResponses/errors');
const express = require('express');
const router = express.Router();
const service = require('./service');
const { enforceAccountId } = require('../../auth/account-scope');
const { requireManagerOrAdmin, requireAdmin } = require('../../auth/jwt-auth');

router.param('accountID', enforceAccountId);
router.use(requireManagerOrAdmin, express.json());
const handle = fn => async (req, res) => {
   try {
      const result = await fn(req.app.get('db'), Number(req.params.accountID), req.user.user_id, req);
      if (Buffer.isBuffer(result)) return res.type('application/pdf').send(result);
      // Only a numeric batch status (send: 200 or 409) sets the HTTP status. A
      // draft summary's `status` is the draft state ('approved', 'discarded'),
      // not an HTTP code.
      return res.status(Number.isInteger(result.status) ? result.status : 200).json(result);
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      const status = err.statusCode || (err.code === 'P0409' ? 409 : 500);
      return res.status(status).json({ status, message: status === 500 ? 'Statement draft operation failed.' : err.message,
         customerIds: err.customerIds, changed: err.changed });
   }
};
router.post('/send/:accountID/:userID', handle((db, a, u, req) => service.send(db, a, u, req.body.draftIds, req.get('Idempotency-Key'))));
router.get('/:accountID/:userID', handle(async (db, a, u, req) => ({ drafts: await service.listOpen(db, a, req.query.entityId) })));
router.post('/:accountID/:userID', handle(async (db, a, u, req) => ({ drafts: await service.create(db, a, u, req.body) })));
router.get('/:draftId/pdf/:accountID/:userID', handle((db, a, u, req) => service.pdf(db, a, req.params.draftId)));
router.post('/:draftId/approve/:accountID/:userID', requireAdmin, handle((db, a, u, req) => service.transition(db, a, u, req.params.draftId, 'approved')));
router.post('/:draftId/discard/:accountID/:userID', handle((db, a, u, req) => service.transition(db, a, u, req.params.draftId, 'discarded', req.body.reason)));
module.exports = router;
