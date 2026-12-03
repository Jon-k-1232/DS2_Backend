const { sendDatabaseError } = require('../../serverResponses/errors');
const { committedResponse } = require('../../utils/committedResponse');
const express = require('express');
const { enforceAccountId } = require('../auth/account-scope');
const jobCategoriesRouter = express.Router();
jobCategoriesRouter.param('accountID', enforceAccountId);
const jobCategoriesService = require('./jobCategories-service');
const { requireObjectBody } = require('../../utils/requestValidation');
const jsonParser = express.json();
const { sanitizeFields } = require('../../utils/sanitizeFields');
const { createGrid } = require('../../utils/gridFunctions');
const { restoreDataTypesJobCategoriesOnCreate, restoreDataTypesJobCategoriesOnUpdate } = require('./jobCategoriesObjects');
const jobTypeService = require('../jobType/jobType-service');

// Create a new job category
jobCategoriesRouter.route('/createJobCategory/:accountID/:userID').post(jsonParser, requireObjectBody('jobCategory'), async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      const sanitizedNewJobCategory = sanitizeFields(req.body.jobCategory);

      // Create new object with sanitized fields
      const jobCategoriesTableFields = restoreDataTypesJobCategoriesOnCreate(sanitizedNewJobCategory);
      // Trust the account from the (guard-verified) URL, never the request body.
      jobCategoriesTableFields.account_id = Number(accountID);
      jobCategoriesTableFields.created_by_user_id = Number(req.user.user_id);

      // Post new job category
      await jobCategoriesService.createJobCategory(db, jobCategoriesTableFields);
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.send({
         message: err.message || 'An error occurred while updating the Job Category.',
         status: 500
      });
   }
});

// Edit a job category
jobCategoriesRouter.route('/updateJobCategory/:accountID/:userID').put(jsonParser, requireObjectBody('jobCategory'), async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      const sanitizedUpdatedJobCategory = sanitizeFields(req.body.jobCategory);

      // Create new object with sanitized fields
      const jobCategoriesTableFields = restoreDataTypesJobCategoriesOnUpdate(sanitizedUpdatedJobCategory);
      // Trust the account from the (guard-verified) URL, never the request body.
      jobCategoriesTableFields.account_id = Number(accountID);

      // Update the Job category
      const affectedRows = await jobCategoriesService.updateJobCategory(db, jobCategoriesTableFields, accountID);
      if (!affectedRows) {
         return res.status(404).send({ message: 'Job category not found.', status: 404 });
      }
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.send({
         message: err.message || 'An error occurred while updating the Job Category.',
         status: 500
      });
   }
});

// Delete a job category
jobCategoriesRouter.route('/deleteJobCategory/:jobCategoryID/:accountID/:userID').delete(async (req, res) => {
   const db = req.app.get('db');
   const { jobCategoryID, accountID } = req.params;

   try {
      const foundJobTypes = await jobTypeService.getJobTypesByJobCategoryID(db, accountID, jobCategoryID);
      if (foundJobTypes.length) throw new Error('Job Category is in use by Job Types.');

      // Delete the Job category
      const affectedRows = await jobCategoriesService.deleteJobCategory(db, jobCategoryID, accountID);
      if (!affectedRows) {
         return res.status(404).send({ message: 'Job category not found.', status: 404 });
      }
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.send({
         message: err.message || 'An error occurred while updating the Job Category.',
         status: 500
      });
   }
});

// get single job category
jobCategoriesRouter.route('/getSingleJobCategory/:jobCategoryID/:accountID/:userID').get(async (req, res) => {
   const db = req.app.get('db');
   const { jobCategoryID, accountID } = req.params;
   const activeJobCategory = await require('../../utils/actorNames')(db,accountID,await jobCategoriesService.getSingleJobCategory(db, jobCategoryID, accountID),'created_by_user_id','created_by_user_name');
   if (!activeJobCategory.length) return res.status(404).send({ status: 404, message: 'Job category not found.' });

   const activeJobCategoriesData = {
      activeJobCategory,
      grid: createGrid(activeJobCategory)
   };

   res.send({
      activeJobCategoriesData,
      message: 'Successfully retrieved job category.',
      status: 200
   });
});

module.exports = jobCategoriesRouter;

const sendUpdatedTableWith200Response = async (db, res, accountID) => committedResponse(res, 'Successfully saved job category changes.', async () => {
   // Get all Job Categories
   const activeJobCategories = await jobCategoriesService.getActiveJobCategories(db, accountID);

   const activeJobCategoriesData = {
      activeJobCategories,
      grid: createGrid(activeJobCategories)
   };

   return {
      jobCategoriesList: { activeJobCategoriesData },
      message: 'Successfully saved job category changes.',
      status: 200
   };
});
