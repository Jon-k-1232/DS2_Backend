const { sendLegacyReadError } = require('../../serverResponses/errors');
const { committedResponse } = require('../../utils/committedResponse');
const express = require('express');
const { enforceAccountId } = require('../auth/account-scope');
const workDescriptionsRouter = express.Router();
workDescriptionsRouter.param('accountID', enforceAccountId);
const workDescriptionService = require('./workDescriptions-service');
const jsonParser = express.json();
const { sanitizeFields } = require('../../utils/sanitizeFields');
const { restoreDataTypesWorkDescriptionTableOnCreate, restoreDataTypesWorkDescriptionTableOnUpdate } = require('./workDescriptionsObjects');
const { createGrid } = require('../../utils/gridFunctions');
const transactionsService = require('../transactions/transactions-service');

function validateEstimatedTime(req, res, next) {
   const value = req.body?.workDescription?.estimatedTime;
   // Forms historically save null and blank estimates as zero. An omitted
   // estimate is invalid. Only accept decimal notation from text inputs.
   const input = typeof value === 'string' ? value.trim() : value;
   const decimal = typeof input === 'string' && (input === '' || /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(input));
   const hours = decimal || input === null ? Number(input) : input;
   if (typeof hours !== 'number' || Number.isNaN(hours) || hours < 0) {
      return res.status(400).send({ status: 400, message: 'Estimated time must be a non-negative number of hours' });
   }
   if ((Number.isFinite(hours) && !Number.isInteger(hours)) || (decimal && /\.\d*[1-9]/.test(input))) {
      return res.status(400).send({ status: 400, message: 'Estimated time must be a whole number of hours' });
   }
   if (hours > 2147483647) {
      return res.status(400).send({ status: 400, message: 'Estimated time must be at most 2147483647 hours' });
   }
   next();
}

// Create a new workDescription
workDescriptionsRouter.route('/createWorkDescription/:accountID/:userID').post(jsonParser, validateEstimatedTime, async (req, res, next) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      const sanitizedNewWorkDescription = sanitizeFields(req.body.workDescription);
      // Create new object with sanitized fields
      const workDescriptionTableFields = restoreDataTypesWorkDescriptionTableOnCreate(sanitizedNewWorkDescription, accountID, req.user.user_id);

      // Post new workType
      await workDescriptionService.createWorkDescription(db, workDescriptionTableFields);
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (error) {
      next(error);
   }
});

// Get single work description
workDescriptionsRouter.route('/getSingleWorkDescription/:workDescriptionID/:accountID/:userID').get(async (req, res) => {
   const db = req.app.get('db');
   const { workDescriptionID, accountID } = req.params;

   try {
      // Get single work description
      const workDescriptionData = await require('../../utils/actorNames')(db,accountID,await workDescriptionService.getSingleWorkDescription(db, workDescriptionID, accountID),'created_by_user_id','created_by_user_name');
      if (!workDescriptionData.length) return res.status(404).send({ status: 404, message: 'Work description not found.' });

      const activeWorkDescriptionData = {
         workDescriptionData,
         grid: createGrid(workDescriptionData)
      };

      res.send({
         activeWorkDescriptionData,
         message: 'Successful',
         status: 200
      });
   } catch (error) {
      sendLegacyReadError(error, req, res, 'Error getting workDescription.');
   }
});

// Update workDescription
workDescriptionsRouter.route('/updateWorkDescription/:accountID/:userID').put(jsonParser, validateEstimatedTime, async (req, res, next) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      const sanitizedUpdatedWorkDescription = sanitizeFields(req.body.workDescription);

      // Create new object with sanitized fields
      const workDescriptionTableFields = restoreDataTypesWorkDescriptionTableOnUpdate(sanitizedUpdatedWorkDescription);
      // Trust the account from the (guard-verified) URL, never the request body.
      workDescriptionTableFields.account_id = Number(accountID);

      // Update workDescription
      const affectedRows = await workDescriptionService.updateWorkDescription(db, workDescriptionTableFields, accountID);
      if (!affectedRows) {
         return res.status(404).send({ message: 'Work description not found.', status: 404 });
      }
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (error) {
      next(error);
   }
});

// Delete workDescription
workDescriptionsRouter.route('/deleteWorkDescription/:workDescriptionID/:accountID/:userID').delete(async (req, res, next) => {
   const db = req.app.get('db');
   const { workDescriptionID, accountID } = req.params;

   try {
      // Refuse with a clear message instead of letting a raw FK constraint
      // violation (general_work_description_id is NOT NULL on
      // customer_transactions) bubble up to the client.
      const linkedTransactions = await transactionsService.getTransactionsByGeneralWorkDescriptionID(db, accountID, workDescriptionID);
      if (linkedTransactions.length) {
         return res.send({ status: 500, message: 'This work description is in use by one or more transactions and cannot be deleted.' });
      }

      // Delete workDescription
      const affectedRows = await workDescriptionService.deleteWorkDescription(db, workDescriptionID, accountID);
      if (!affectedRows) {
         return res.status(404).send({ message: 'Work description not found.', status: 404 });
      }
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (error) {
      next(error);
   }
});

module.exports = workDescriptionsRouter;

const sendUpdatedTableWith200Response = async (db, res, accountID) => committedResponse(res, 'Successful', async () => {
   // Get all workTypes
   const workDescriptionsData = await workDescriptionService.getActiveWorkDescriptions(db, accountID);

   const activeWorkDescriptionsData = {
      workDescriptionsData,
      grid: createGrid(workDescriptionsData)
   };

   return {
      workDescriptionsList: { activeWorkDescriptionsData },
      message: 'Successful',
      status: 200
   };
});
