const { sendDatabaseError } = require('../../serverResponses/errors');
const { committedResponse } = require('../../utils/committedResponse');
const { requireAccountRow } = require('../../utils/relatedAccount');
const express = require('express');
const { enforceAccountId } = require('../auth/account-scope');
const jobTypeRouter = express.Router();
jobTypeRouter.param('accountID', enforceAccountId);
const jobTypeService = require('./jobType-service');
const { requireObjectBody, positiveInteger } = require('../../utils/requestValidation');
const jsonParser = express.json();
const { sanitizeFields } = require('../../utils/sanitizeFields');
const { restoreDataTypesJobTypeTableOnCreate, restoreDataTypesJobTypeTableOnUpdate } = require('./jobTypeObjects');
const { createGrid } = require('../../utils/gridFunctions');
const jobService = require('../job/job-service');

const validateJobType = (req, res, next) => {
   const { customerJobCategory, jobDescription } = req.body.jobType;
   if (!positiveInteger(customerJobCategory)) {
      return res.status(400).json({ status: 400, message: 'Choose a valid job category.' });
   }
   if (typeof jobDescription !== 'string' || !jobDescription.trim() || jobDescription.length > 2000) {
      return res.status(400).json({ status: 400, message: 'Enter a job description of 1 to 2000 characters.' });
   }
   next();
};

// Create a new jobType
jobTypeRouter.route('/createJobType/:accountID/:userID').post(jsonParser, requireObjectBody('jobType'), validateJobType, async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      const sanitizedNewJobType = sanitizeFields(req.body.jobType);

      // Create new object with sanitized fields
      const jobTypeTableFields = restoreDataTypesJobTypeTableOnCreate(sanitizedNewJobType);
      // Trust the account from the (guard-verified) URL, never the request body.
      jobTypeTableFields.account_id = Number(accountID);
      jobTypeTableFields.created_by_user_id = Number(req.user.user_id);

      await requireAccountRow(db, 'customer_job_categories', 'customer_job_category_id', jobTypeTableFields.customer_job_category_id, accountID, 'Job category', 404);

      // Post new jobType
      await jobTypeService.createJobType(db, jobTypeTableFields);
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (error) {
      if (sendDatabaseError(error, req, res)) return;
      const status = error.statusCode || 500;
      res.status(status).send({ status, message: status === 500 ? 'Error creating job type.' : error.message });
   }
});

// Get single jobType
jobTypeRouter
   .route('/getSingleJobType/:jobTypeID/:accountID/:userID')
   // .all( requireAuth )
   .get(async (req, res) => {
      const db = req.app.get('db');
      const { jobTypeID, accountID } = req.params;

      const activeJobs = await require('../../utils/actorNames')(db,accountID,await jobTypeService.getSingleJobType(db, jobTypeID, accountID),'created_by_user_id','created_by_user_name');
      if (!activeJobs.length) return res.status(404).send({ status: 404, message: 'Job type not found.' });

      const activeJobData = {
         activeJobs,
         grid: createGrid(activeJobs)
      };

      res.send({
         activeJobData,
         message: 'Successfully retrieved single jobType.',
         status: 200
      });
   });

// Update a jobType
jobTypeRouter.route('/updateJobType/:accountID/:userID').put(jsonParser, requireObjectBody('jobType'), validateJobType, async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      const sanitizedUpdatedJobType = sanitizeFields(req.body.jobType);
      // Create new object with sanitized fields
      const jobTypeTableFields = restoreDataTypesJobTypeTableOnUpdate(sanitizedUpdatedJobType);
      // Trust the account from the (guard-verified) URL, never the request body.
      jobTypeTableFields.account_id = Number(accountID);

      const [existing] = await jobTypeService.getSingleJobType(db, jobTypeTableFields.job_type_id, accountID);
      if (!existing) return res.status(404).send({ message: 'Job type not found.', status: 404 });

      await requireAccountRow(db, 'customer_job_categories', 'customer_job_category_id', jobTypeTableFields.customer_job_category_id, accountID, 'Job category', 404);

      // Update jobType
      const affectedRows = await jobTypeService.updateJobType(db, jobTypeTableFields, accountID);
      if (!affectedRows) {
         return res.status(404).send({ message: 'Job type not found.', status: 404 });
      }
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (error) {
      if (sendDatabaseError(error, req, res)) return;
      const status = error.statusCode || 500;
      res.status(status).send({ status, message: status === 500 ? 'Error updating job type.' : error.message });
   }
});

// Delete a jobType
jobTypeRouter.route('/deleteJobType/:jobTypeID/:accountID/:userID').delete(async (req, res) => {
   const db = req.app.get('db');
   const { jobTypeID, accountID } = req.params;

   try {
      const foundJobs = await jobService.getSingleJobType(db, jobTypeID, accountID);
      if (foundJobs.length) throw new Error('Cannot delete jobType that is in use.');

      // Delete jobType
      const affectedRows = await jobTypeService.deleteJobType(db, jobTypeID, accountID);
      if (!affectedRows) {
         return res.status(404).send({ message: 'Job type not found.', status: 404 });
      }
      await sendUpdatedTableWith200Response(db, res, accountID);
   } catch (error) {
      if (sendDatabaseError(error, req, res)) return;
      console.error(error.message);
      res.send({
         message: error.message || 'Error deleting jobType.',
         status: 500
      });
   }
});

module.exports = jobTypeRouter;

const sendUpdatedTableWith200Response = async (db, res, accountID) => committedResponse(res, 'Successfully saved job type changes.', async () => {
   // Get all jobTypes
   const jobTypesData = await jobTypeService.getActiveJobTypes(db, accountID);

   const activeJobTypesData = {
      jobTypesData,
      grid: createGrid(jobTypesData)
   };

   return {
      jobTypesList: { activeJobTypesData },
      message: 'Successfully saved job type changes.',
      status: 200
   };
});
