const { errorHandler, sendDatabaseError } = require('../../serverResponses/errors');
const { committedResponse } = require('../../utils/committedResponse');
const { validateLedgerInput } = require('../../utils/ledgerInput');
const { id } = require('../../utils/ledgerAction');
const express = require('express');
const jsonParser = express.json();
const { sanitizeFields } = require('../../utils/sanitizeFields');
const { enforceAccountId } = require('../auth/account-scope');
const retainerRouter = express.Router();
retainerRouter.param('accountID', enforceAccountId);
const { requireAccountRow } = require('../../utils/relatedAccount');
const retainerService = require('./retainer-service');
const { restoreDataTypesRetainersTableOnCreate, restoreDataTypesRetainersTableOnUpdate } = require('./retainerObjects');
const { createRetainerCore, updateRetainerCore, deleteRetainerCore } = require('./retainer-logic');
const { createGrid, generateTreeGridData } = require('../../utils/gridFunctions');

// Create a new retainer
retainerRouter.route('/createRetainer/:accountID/:userID').post(jsonParser, async (req, res, next) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      validateLedgerInput(req.body?.retainer, 'retainer', { update: false, signedAmount: true });
      const sanitizedNewRetainer = sanitizeFields(req.body.retainer || {});
      validateLedgerInput(sanitizedNewRetainer, 'retainer', { update: false, signedAmount: true });

      // Create new object with sanitized fields
      const retainerTableFields = restoreDataTypesRetainersTableOnCreate(sanitizedNewRetainer);
      // Audit trail: the AUTHENTICATED user, never a caller-supplied id
      // (loggedByUserID in the body or the URL :userID).
      if (req.user?.user_id) retainerTableFields.created_by_user_id = Number(req.user.user_id);

      // Post new retainer. The account comes from the (guard-verified) URL and
      // the customer must belong to it; see retainer-logic.createRetainerCore.
      const created = await require('../payments/ledger-helpers').withTransaction(db, async trx => {
         await require('../../utils/ledgerAction').actionContext(trx, Number(req.user.user_id), 'Manual retainer entry');
         const row = await createRetainerCore(trx, { accountId: Number(accountID), retainerFields: retainerTableFields });
         await require('../duplicates/duplicates-service').detectCreated(trx, 'retainer', row, Number(req.user.user_id));
         return row;
      });
      await sendUpdatedTableWith200Response(db, res, accountID, 'Successfully created new retainer.', {retainers:[created]});
   } catch (err) {
      return errorHandler(err, req, res, next);
   }
});

// Update a retainer
retainerRouter.route('/updateRetainer/:accountID/:userID').put(jsonParser, async (req, res, next) => {
   const db = req.app.get('db');
   const { accountID } = req.params;

   try {
      validateLedgerInput(req.body?.retainer, 'retainer', { update: true });
      const sanitizedUpdatedRetainer = sanitizeFields(req.body.retainer || {});
      validateLedgerInput(sanitizedUpdatedRetainer, 'retainer', { update: true });

      // Create new object with sanitized fields
      const retainerTableFields = restoreDataTypesRetainersTableOnUpdate(sanitizedUpdatedRetainer);
      // Trust the account from the (guard-verified) URL, never the request body.
      retainerTableFields.account_id = Number(accountID);

      // Update retainer — preserves the chain's draw history (balance shifts by
      // the starting-amount delta; active flag follows the balance).
      await updateRetainerCore(db, { accountId: Number(accountID), retainerFields: retainerTableFields });
      await sendUpdatedTableWith200Response(db, res, accountID, 'Successfully updated retainer.', async()=>({retainers:await retainerService.getSingleRetainer(db,accountID,retainerTableFields.retainer_id)}));
   } catch (err) {
      return errorHandler(err, req, res, next);
   }
});

// Delete a retainer
retainerRouter.route('/deleteRetainer/:retainerID/:accountID/:userID').delete(jsonParser, async (req, res, next) => {
   const db = req.app.get('db');
   const { retainerID, accountID } = req.params;

   try {
      // Refuses while ANY row of the retainer's chain is referenced by a
      // transaction or payment, or the chain has draw-down snapshots (draws
      // reference the snapshot ids, so checking only this row missed them).
      await deleteRetainerCore(db, { accountId: Number(accountID), retainerId: id(retainerID) });
      await sendUpdatedTableWith200Response(db, res, accountID, 'Successfully deleted retainer.', {deletedRetainers:[Number(retainerID)]});
   } catch (err) {
      return errorHandler(err, req, res, next);
   }
});

// get single retainer
retainerRouter.route('/getSingleRetainer/:retainerID/:accountID/:userID').get(async (req, res, next) => {
   const db = req.app.get('db');

   try {
      const { retainerID, accountID } = req.params;
      const retainerId = id(retainerID);
      const activeRetainer = await require('../../utils/actorNames')(db,accountID,await retainerService.getSingleRetainer(db, accountID, retainerId),'created_by_user_id','created_by_user_name');

      if (!activeRetainer.length) {
         return res.status(404).send({ message: 'No matching retainer record found.', status: 404 });
      }

      const activeRetainerData = {
         activeRetainer,
         grid: createGrid(activeRetainer),
         treeGrid: generateTreeGridData(activeRetainer, 'retainer_id', 'parent_retainer_id')
      };

      res.send({
         activeRetainerData,
         message: 'Successfully retrieved single retainer.',
         status: 200
      });
   } catch (err) {
      return errorHandler(err, req, res, next);
   }
});

// Get active retainers for a customer
retainerRouter.route('/getActiveRetainers/:customerID/:accountID/:userID').get(async (req, res, next) => {
   const db = req.app.get('db');
   const { accountID, customerID } = req.params;
   try {
      await requireAccountRow(db, 'customers', 'customer_id', id(customerID), accountID, 'Client', 404);
      const activeRetainers = await retainerService.getMostRecentRecordOfCustomerRetainers(db, accountID, customerID);

      const activeRetainerData = {
         activeRetainers,
         grid: createGrid(activeRetainers),
         treeGrid: generateTreeGridData(activeRetainers, 'retainer_id', 'parent_retainer_id')
      };

      res.send({
         activeRetainerData,
         message: 'Successfully retrieved active retainers.',
         status: 200
      });
   } catch (err) {
      return errorHandler(err, req, res, next);
   }
});

const eventService = require('./retainer-events');
const { route: eventRoute } = require('../../utils/ledgerAction');
retainerRouter.get('/:retainerID/events/:accountID/:userID', eventRoute(req => eventService.history(req.app.get('db'), Number(req.params.accountID), req.params.retainerID)));
retainerRouter.post('/:retainerID/events/:accountID/:userID', require('../auth/jwt-auth').requireAdmin, jsonParser, eventRoute(req => eventService.createEvent(req.app.get('db'), {accountId:Number(req.params.accountID),actorId:Number(req.user.user_id),retainerId:req.params.retainerID,body:req.body})));

module.exports = retainerRouter;

const sendUpdatedTableWith200Response = (db,res,accountID,message='Successfully saved retainer.',changed={}) =>
   committedResponse(res,message,async()=>({...await require('../../utils/listPayload').firstPage(db,accountID,'retainers'),changed:typeof changed==='function'?await changed():changed}));

retainerRouter.get('/getRetainers/:accountID/:userID',async(req,res)=>{
 try{const options=require('../../utils/lookupParams').lookupParams(req.query);const {retainers,totalCount}=await retainerService.getRetainersPage(req.app.get('db'),req.params.accountID,options);
 res.send({status:200,accountRetainersList:{activeRetainerData:{activeRetainers:retainers,partial:true,pagination:require('../../utils/pagination').getPaginationMetadata(totalCount,options.page,options.limit)}}});
 }catch(e){
    if (sendDatabaseError(e, req, res)) return;
    const status=e.statusCode||500;res.status(status).send({status,message:status===500?'Unable to load retainers. Try again.':e.message});}
});
