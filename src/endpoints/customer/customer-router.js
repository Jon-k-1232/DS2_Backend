const { readHandler, checkCancelled } = require('../../utils/readCancellation');
const { sendDatabaseError } = require('../../serverResponses/errors');
const { committedResponse } = require('../../utils/committedResponse');
const { lockCustomerLedger, ruleError } = require('../payments/ledger-helpers');
const express = require('express');
const { gzip, constants: zlib } = require('node:zlib');
const gzipAsync = require('node:util').promisify(gzip);
const jsonParser = express.json();
const { enforceAccountId } = require('../auth/account-scope');
const customerRouter = express.Router();
customerRouter.param('accountID', enforceAccountId);
const customerService = require('./customer-service');
const invoiceService = require('../invoice/invoice-service');
const transactionsService = require('../transactions/transactions-service');
const jobService = require('../job/job-service');
const recurringCustomerService = require('../recurringCustomer/recurringCustomer-service');
const retainerService = require('../retainer/retainer-service');
const paymentsService = require('../payments/payments-service');
const { createGrid, generateTreeGridData, readGrid, readTreeGrid } = require('../../utils/gridFunctions');
const { id } = require('../../utils/ledgerAction');
const { requireObjectBody, validateQuery, positiveInteger } = require('../../utils/requestValidation');
const { sanitizeFields } = require('../../utils/sanitizeFields');
const { requireManagerOrAdmin } = require('../auth/jwt-auth');
const { restoreDataTypesRecurringCustomerTableOnCreate, restoreDataTypesRecurringCustomerTableOnUpdate } = require('../recurringCustomer/recurringCustomerObjects');
const {
   restoreDataTypesCustomersOnCreate,
   restoreDataTypesCustomersInformationOnCreate,
   restoreDataTypesCustomersOnUpdate,
   restoreDataTypesCustomersInformationOnUpdate
} = require('./customerObjects');
const { getPaginationParams, getPaginationMetadata } = require('../../utils/pagination');
const { buildStatementData, renderStatementPdf } = require('./customer-statement');

// Compact identity directory for pickers. Limit is capped at 100; selected
// inactive clients can be resolved by ID without loading their whole ledger.
customerRouter.get('/lookup/:accountID/:userID',requireManagerOrAdmin,async(req,res)=>{
   try {
      const options=require('../../utils/lookupParams').lookupParams(req.query);
      const customerId=req.query.customerId;
      if(customerId && (typeof customerId!=='string' || !/^[1-9]\d*$/.test(customerId) || Number(customerId)>2147483647))throw require('../payments/ledger-helpers').ruleError('Invalid client.',400);
      const customers=await customerService.searchCustomers(req.app.get('db'),req.params.accountID,{...options,customerId});
      if(customerId && !customers.length)return res.status(404).send({status:404,message:'Client not found.'});
      res.send({status:200,customers});
   }catch(e){
      if (sendDatabaseError(e, req, res)) return;
      const status=e.statusCode||500;res.status(status).send({status,message:status===500?'Unable to find clients. Try again.':e.message});}
});

// Create New Customer
customerRouter
   .route('/createCustomer/:accountID/:userID')
   .all(requireManagerOrAdmin)
   .post(jsonParser, requireObjectBody('customer', 'Client must be a non-empty object.'),async (req, res) => {
   const db = req.app.get('db');
   // Trust account_id / created_by_user_id from the authenticated request —
   // the URL account (already guard-verified by enforceAccountId against
   // req.user.account_id) and the session user — never from the request
   // body. The body previously supplied accountID directly (and userID for
   // created_by_user_id on customer_information), so any caller reaching this
   // route could write a customer into an arbitrary account_id / attribute
   // creation to an arbitrary user_id.
   const trustedAccountId = Number(req.params.accountID);
   const trustedUserId = Number(req.user.user_id);
   const sanitizedNewCustomer = sanitizeFields(req.body.customer);

   try {
      // Create new object with sanitized fields
      const customerTableFields = restoreDataTypesCustomersOnCreate(sanitizedNewCustomer);
      customerTableFields.account_id = trustedAccountId;
      customerService.requireClientName(customerTableFields);

      // Check for duplicate customer
      const duplicateCustomerDisplay = await db('customers').where({account_id:trustedAccountId,display_name:customerTableFields.display_name,is_customer_active:true}).first();
      if (duplicateCustomerDisplay) throw ruleError('Client already exists with that name.', 409);

      // customers + customer_information (+ recurring_customers, when the new
      // customer is flagged recurring) are inserted atomically. Previously
      // each insert ran independently against the plain `db` connection, so a
      // failure on customer_information (or the recurring insert) left a real,
      // permanent customers row behind with no contact record and no normal
      // way to reach it — getActiveCustomers/getCustomerByID both INNER JOIN
      // customer_information, so the orphan wouldn't even show up to fix.
      const createdCustomer = await db.transaction(async trx => {
         // Post new customer
         const customerData = await customerService.createCustomer(trx, customerTableFields);
         if (!Object.keys(customerData).length) throw ruleError('Error Inserting Client Into Client Table.', 500);

         // Need the customer number to post to customer_information table, then merge customer to sanitizedData, then insert
         const { customer_id } = customerData;
         const updatedWithCustomerID = { ...sanitizedNewCustomer, customer_id };
         const customerInfoTableFields = restoreDataTypesCustomersInformationOnCreate(updatedWithCustomerID);
         customerInfoTableFields.account_id = trustedAccountId;
         customerInfoTableFields.created_by_user_id = trustedUserId;

         // Post new customer information
         const customerInfo = await customerService.createCustomerInformation(trx, customerInfoTableFields);
         if (!Object.keys(customerInfo).length) throw ruleError('Error Inserting Client Into Client Information Table.', 500);

         // Check for recurring customer
         if (customerTableFields.is_recurring) {
            const recurringCustomerTableFields = restoreDataTypesRecurringCustomerTableOnCreate(sanitizedNewCustomer, customer_id);
            recurringCustomerTableFields.account_id = trustedAccountId;
            recurringCustomerTableFields.created_by_user_id = trustedUserId;
            const recurringCustomer = await recurringCustomerService.createRecurringCustomer(trx, recurringCustomerTableFields);
            if (!Object.keys(recurringCustomer).length) throw ruleError('Error Inserting Client Into Recurring Client Table.', 500);
         }
         return customerData;
      });

      return committedResponse(res,'Successfully created customer.',async()=>({
         ...await require('../../utils/listPayload').firstPage(db,trustedAccountId,'customers'),
         changed:{customers:await customerService.searchCustomers(db,trustedAccountId,{customerId:createdCustomer.customer_id}),recurringCustomers:await recurringCustomerService.getActiveRecurringCustomers(db,trustedAccountId).where('recurring_customers.customer_id',createdCustomer.customer_id)}
      }));
   } catch (err) {
      if (sendDatabaseError(err, req, res, { 500: 'An error occurred while creating the client.' })) return;
      console.log(err);
      res.send({
         message: err.isLedgerRule ? err.message : 'An error occurred while creating the client.',
         status: err.isLedgerRule && err.statusCode === 400 ? 400 : 500
      });
   }
});

// Get customer by ID, and all associated data for customer profile
customerRouter
   .route('/activeCustomers/customerByID/:accountID/:userID/:customerID')
   .all(requireManagerOrAdmin)
   .get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   try {
   const { accountID, customerID } = req.params;

   // Entry forms request only their needed history. The full client-profile
   // route remains available for its actual history/tree views.
   if(req.query.section != null){
      if(!['invoices','payments','retainers'].includes(req.query.section) || !/^[1-9]\d*$/.test(customerID) || Number(customerID)>2147483647)
         return res.status(400).send({status:400,message:'Invalid client profile section or client.'});
      if(!await db('customers').where({account_id:Number(accountID),customer_id:Number(customerID)}).first('customer_id'))
         return res.status(404).send({status:404,message:'Client not found.'});
      if(req.query.section==='payments')return res.send({status:200,customerPaymentData:{customerPayments:await paymentsService.getActivePaymentsForCustomer(db,accountID,customerID)}});
      if(req.query.section==='retainers')return res.send({status:200,customerRetainerData:{customerRetainers:await retainerService.getCustomerRetainersByID(db,accountID,customerID)}});
      const customerInvoices=await invoiceService.getCustomerInvoiceByID(db,accountID,customerID);
      return res.send({status:200,customerInvoiceData:{customerInvoices}});
   }

   const [[customerContactData], customerRetainers, customerPayments, customerInvoices, customerTransactions, customerJobs] = await Promise.all([
      customerService.getCustomerByID(db, accountID, customerID),
      retainerService.getCustomerRetainersByID(db, accountID, customerID),
      paymentsService.getActivePaymentsForCustomer(db, accountID, customerID),
      invoiceService.getCustomerInvoiceByID(db, accountID, customerID),
      transactionsService.getCustomerTransactionsByID(db, accountID, customerID),
      jobService.getActiveCustomerJobs(db, accountID, customerID)
   ]);

   checkCancelled();
   if (!customerContactData) {
      return res.status(404).send({ message: 'Client not found.', status: 404 });
   }

   const customerData = {
      customerData: customerContactData,
      grid: await readGrid(customerContactData)
   };

   const customerRetainerData = {
      customerRetainers,
      grid: await readGrid(customerRetainers),
      treeGrid: await readTreeGrid(customerRetainers, 'retainer_id', 'parent_retainer_id')
   };

   const customerPaymentData = {
      customerPayments,
      grid: await readGrid(customerPayments)
   };

   const customerInvoiceData = {
      customerInvoices,
      grid: await readGrid(customerInvoices),
      treeGrid: await readTreeGrid(customerInvoices, 'customer_invoice_id', 'parent_invoice_id')
   };

   const customerTransactionData = {
      customerTransactions,
      grid: await readGrid(customerTransactions)
   };

   const jobTreeGrid = await readTreeGrid(customerJobs, 'customer_job_id', 'parent_job_id');
   const latestJobs = new Map(jobService.latestFamilyVersions(customerJobs)
      .map(job => [job.parent_job_id || job.customer_job_id, job]));
   jobTreeGrid.rows.forEach(parentRow => {
      const latest = latestJobs.get(parentRow.customer_job_id);
      if (latest) parentRow.current_job_total = Number(latest.current_job_total) || 0;
   });

   const customerJobData = {
      customerJobs,
      grid: await readGrid(customerJobs),
      treeGrid: jobTreeGrid
   };

   const profile = {
      customerData,
      customerRetainerData,
      customerPaymentData,
      customerInvoiceData,
      customerTransactionData,
      customerJobData,
      message: 'Successfully Retrieved Data.',
      status: 200
   };
   // The complete history includes the register, grid and tree representations.
   // Compress large histories on the worker pool for browsers that accept gzip.
   const rowCount = customerTransactions.length + customerJobs.length + customerInvoices.length + customerPayments.length + customerRetainers.length;
   if (rowCount >= 256) {
      res.vary('Accept-Encoding');
      if (req.get('Accept-Encoding') && req.acceptsEncodings('gzip', 'identity') === 'gzip') {
         const bytes = await gzipAsync(JSON.stringify(profile), { level: zlib.Z_BEST_SPEED });
         checkCancelled();
         return res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' }).send(bytes);
      }
   }
   return res.send(profile);
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      // Express 4 never forwards awaited rejections — without this, a single
      // failed query (e.g. a non-numeric customerID reaching knex) escapes as
      // an unhandled rejection and kills the process on Node 24.21.0.
      console.log(err);
      res.send({
         message: err.message || 'An error occurred while retrieving the client profile.',
         status: 500
      });
   }
}));

// Customer statement PDF — opening balance, activity in range, closing balance.
customerRouter
   .route('/statement/:accountID/:userID/:customerID')
   .all(requireManagerOrAdmin)
   .get(async (req, res, next) => {
   const db = req.app.get('db');
   try {
      const { accountID, customerID } = req.params;
      const { start, end } = req.query;

      const statementData = await buildStatementData(db, accountID, id(customerID), { start, end });
      const pdfBuffer = await renderStatementPdf(statementData, statementData.accountInfo || {});

      const safeName = String(statementData.customer.display_name || customerID).replace(/[^a-z0-9]+/gi, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="statement_${safeName}_${new Date().toISOString().slice(0, 10)}.pdf"`);
      return res.status(200).send(pdfBuffer);
   } catch (err) {
      next(err);
   }
});

// Update Customer
customerRouter
   .route('/updateCustomer/:accountID/:userID')
   .all(requireManagerOrAdmin)
   .put(jsonParser, requireObjectBody('customer', 'Client must be a non-empty object.'), async (req, res, next) => {
   const db = req.app.get('db');
   try {
      const sanitizedUpdatedCustomer = sanitizeFields(req.body.customer);
      const customerID = id(req.body.customer.customerID);

      // Restore data types and map to DB fields
      const customerTableFields = restoreDataTypesCustomersOnUpdate(sanitizedUpdatedCustomer);
      const customerInfoTableFields = restoreDataTypesCustomersInformationOnUpdate(sanitizedUpdatedCustomer);
      // Trust the account from the (guard-verified) URL, never the request body.
      const trustedAccountId = Number(req.params.accountID);
      customerTableFields.account_id = trustedAccountId;
      customerService.requireClientName(customerTableFields);
      customerInfoTableFields.account_id = trustedAccountId;
      const createRecurringCustomerTableFields = restoreDataTypesRecurringCustomerTableOnCreate(sanitizedUpdatedCustomer, customerID);
      const updateRecurringCustomerTableFields = restoreDataTypesRecurringCustomerTableOnUpdate(sanitizedUpdatedCustomer, customerID);
      createRecurringCustomerTableFields.account_id = trustedAccountId;
      createRecurringCustomerTableFields.created_by_user_id = Number(req.user.user_id);
      updateRecurringCustomerTableFields.account_id = trustedAccountId;

      await db.transaction(async trx => {
         await lockCustomerLedger(trx, trustedAccountId, customerID);
         if (Number(sanitizedUpdatedCustomer.recurringCustomerID) > 0) {
            const recurring = await trx('recurring_customers').where({
               account_id: trustedAccountId, recurring_customer_id: id(sanitizedUpdatedCustomer.recurringCustomerID)
            }).first('customer_id');
            if (!recurring) throw ruleError('Recurring client not found in this account.', 404);
            if (Number(recurring.customer_id) !== Number(customerID)) throw ruleError('Recurring row does not belong to this client.', 409);
         }
   
         // Post new customer information
         const updatedCustomer = await customerService.updateCustomer(trx, customerTableFields);
         if (!updatedCustomer) throw ruleError('Client was not found.', 404);
         const updatedContact = await customerService.updateCustomerInformation(trx, customerInfoTableFields);
         if (updatedContact !== 1) throw ruleError('Client contact was not found in this account.', 404);
   
         // Condition: Adding customer to recurring
         if (sanitizedUpdatedCustomer.isCustomerRecurring && !sanitizedUpdatedCustomer.recurringCustomerID) {
            await recurringCustomerService.createRecurringCustomer(trx, createRecurringCustomerTableFields);
            // Condition: Customer is recurring but will need deactivated
         } else if (!sanitizedUpdatedCustomer.isCustomerRecurring && sanitizedUpdatedCustomer.recurringCustomerID > 0) {
            // Ends the plan through the canonical plan path; generated charges stay and the client save is not rolled back.
            await recurringCustomerService.deleteRecurringCustomer(trx, { account_id: trustedAccountId, recurring_customer_id: Number(sanitizedUpdatedCustomer.recurringCustomerID) });
            // Condition: Customer is recurring and needs info updated
         } else if (sanitizedUpdatedCustomer.isCustomerRecurring && sanitizedUpdatedCustomer.recurringCustomerID > 0) {
            await recurringCustomerService.updateRecurringCustomer(trx, updateRecurringCustomerTableFields);
         }
         await recurringCustomerService.reconcileCustomerRecurringFlag(trx, trustedAccountId, customerID);
      });

      return committedResponse(res,'Successfully updated customer.',async()=>({
         ...await require('../../utils/listPayload').firstPage(db,trustedAccountId,'customers'),
         changed:{customers:await customerService.searchCustomers(db,trustedAccountId,{customerId:customerID}),recurringCustomers:await recurringCustomerService.getActiveRecurringCustomers(db,trustedAccountId).where('recurring_customers.customer_id',customerID)},
         warnings:customerTableFields.is_customer_active===false ? await customerService.getDeactivationWarnings(db,trustedAccountId,customerID) : []
      }));
   } catch (err) {
      next(err);
   }
});

// Delete Customer
customerRouter
   .route('/deleteCustomer/:customerID/:accountID/:userID')
   .all(requireManagerOrAdmin)
   .delete(jsonParser, async (req, res, next) => {
      const db = req.app.get('db');
      const { customerID, accountID } = req.params;

      try {
         const customerId = id(customerID);
         const deleted = await db.transaction(async trx => {
            const existing = await trx('customers').select('customer_id')
               .where({ account_id: Number(accountID), customer_id: customerId }).forNoKeyUpdate().first();
            if (!existing) return false;
            // Raw existence checks include inactive/history rows and malformed
            // legacy relations that a joined list would hide. Hold the same
            // customer lock as job and ledger writers until deletion commits.
            const issued = await trx('customer_invoices').where({ account_id: Number(accountID), customer_id: customerId }).whereNull('parent_invoice_id');
            for (const i of issued) await require('../invoice/sentInvoiceLocks').assertUnlocked(trx, accountID, 'customer_invoices', i.customer_invoice_id);
            for (const table of ['customer_jobs', 'customer_retainers_and_prepayments',
               'customer_invoices', 'customer_payments', 'customer_writeoffs',
               'customer_transactions', 'recurring_customers', 'customer_quotes']) {
               if (await trx(table).where({ account_id: Number(accountID), customer_id: customerId }).first()) {
                  throw ruleError('Cannot delete client with associated jobs, retainers, invoices, payments, write-offs, transactions, recurring clients, or quotes. Please disable client instead.', 409);
               }
            }
            await trx('customer_information').where({ account_id: Number(accountID), customer_id: customerId }).del();
            await customerService.deleteCustomer(trx, customerId, accountID);
            return true;
         });
         if (!deleted) return res.status(404).send({ message: 'No matching client record found.', status: 404 });

         return committedResponse(res,'Successfully deleted customer.',async()=>({
            ...await require('../../utils/listPayload').firstPage(db,accountID,'customers'),changed:{deletedCustomers:[customerId]}
         }));
      } catch (err) {
         next(err);
      }
   });

module.exports = customerRouter;

// Paginated active customers
customerRouter
   .route('/activeCustomers/:accountID/:userID')
   .all(requireManagerOrAdmin)
   .get(validateQuery({ page: positiveInteger, limit: positiveInteger }), async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   const { search = '' } = req.query;

   try {
      const { page, limit, offset } = getPaginationParams({
         page: req.query.page || 1,
         limit: req.query.limit || 20
      });

      const { customers, totalCount } = await customerService.getActiveCustomersPaginated(db, accountID, {
         limit,
         offset,
         searchTerm: typeof search === 'string' ? search.trim() : ''
      });

      const grid = createGrid(customers);
      const pagination = getPaginationMetadata(totalCount, page, limit);

      return res.status(200).send({
         customersList: {
            activeCustomerData: {
               activeCustomers: customers,
               grid,
               pagination,
               searchTerm: typeof search === 'string' ? search.trim() : ''
            }
         },
         message: 'Successfully retrieved customers.',
         status: 200
      });
   } catch (error) {
      if (sendDatabaseError(error, req, res)) return;
      console.error('Error fetching paginated customers:', error);
      const isPaginationError = error.message && error.message.includes('Invalid pagination');
      const statusCode = isPaginationError ? 400 : 500;
      res.status(statusCode).send({
         message: error.message || 'An error occurred while retrieving clients.',
         status: statusCode
      });
   }
});
