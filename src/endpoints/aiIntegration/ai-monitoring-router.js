'use strict';

const router = require('express').Router();
const { requireAdmin } = require('../auth/jwt-auth');
const { enforceAccountId } = require('../auth/account-scope');
const service = require('./ai-monitoring-service');

router.param('accountID', enforceAccountId);
router.use(requireAdmin);

function read(drill) {
   return async (req, res, next) => {
      try {
         const params = service.parameters(req.query, req.user.account_id, drill);
         const result = await (drill ? service.drillDown : service.summary)(req.app.get('db'), params);
         res.json(result);
      } catch (err) {
         if (err.status === 400) return res.status(400).json({ message: err.message });
         next(err);
      }
   };
}
router.get('/summary/:accountID/:userID', read(false));
router.get('/rows/:accountID/:userID', read(true));

module.exports = router;
