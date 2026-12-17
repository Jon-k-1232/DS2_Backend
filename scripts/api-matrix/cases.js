'use strict';

const { randomUUID } = require('node:crypto');
const missingId = 2147483646;
const reason = 'Synthetic API matrix fixture';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Phoenix' }).format(new Date());
const admin = 90098;
const customer = 900101;
const job = 9001001;
const uuid = () => randomUUID();
const protectedByRole = r => r.auth.some(g => /require(?:Manager|Admin|SuperAdmin)|ensureAdminAccess/.test(g));

function initialFixtures() {
   return { accountID: 9001, userID: admin, queryUserID: 90011, customerID: customer,
      jobID: job, customerJobID: job, jobCategoryID: 90003, jobTypeID: 900204, workDescriptionID: 90034, notificationID: 91001, pendingID: 91001, flagId: 91001, timesheetEntryID: 91001, entryID: 91002,
      startDate: '2025-01-01', endDate: today(), paymentAmount: 5 };
}

function transaction(date, fields = {}) {
   return { customerID: customer, customerJobID: job, selectedJobID: job, loggedForUserID: 90011,
      selectedGeneralWorkDescriptionID: 90031, transactionDate: date, transactionType: 'Time',
      minutes: 7, quantity: 0.2, unitCost: 150, totalTransaction: 30, isTransactionBillable: true,
      detailedJobDescription: reason, ...fields };
}

// The names in these bodies are the public form fields (including older nested
// envelopes). Missing state is reported as a fixture gap, never as a server 404.
function requestFor(route, f) {
   const { path: p, method } = route;
   const date = today();
   const query = {};
   const params = { ...f };
   const entityId = f.entityID;
   const scope = { customerId: customer, entityId };
   const result = { params, query };
   const set = (body, required) => Object.assign(result, { body, required });
   const idForUpdate = (key, value) => method === 'POST' ? {} : { [key]: value };
   // Owner decision: a negative amount on a new payment, write-off or retainer
   // is one credit. Edits keep the positive-amount rule.
   const signedOnCreate = method === 'POST' ? { signedMoney: 'unitCost' } : {};
   if (p.startsWith('/auth/google')) return set({ credential: 'matrix-google-fixture' }, 'credential');
   if (p.startsWith('/ai-integration/')) return { ...result, expected: 410 };
   if (p.includes('/getInvoices/') || p.includes('/AccountsWithBalance/')) params.invoiceID = 0; // unused list argument
   if (p.includes('/getActiveQuotes/')) params.quoteID = 0;
   if (p.startsWith('/auditRecord/')) params.recordID = f.auditRecordID;
   if (p.startsWith('/credit-memos/')) params.recordID = p.includes('/reversals/') ? f.reversalID : f.memoID;
   if (p.startsWith('/refunds/')) params.recordID = f.refundID;
   if (p.startsWith('/invoice-voids/')) params.recordID = f.voidID;
   if (p.startsWith('/pending-payments/')) params.paymentID = f.pendingID;
   if (p.includes('/soft-delete/')) params.paymentID = 91002;
   if (p.includes('/deleteTimesheetEntry/')) params.timesheetEntryID = 91003;
   if (p.includes('/flags/')) {
      query.customerId = 900105;
      params.flagId = p.startsWith('/accountAudit/') ? 91002 : 91001;
   }
   if (p.includes('/billing-entities/review/')) params.entryID = f.entityReviewID;
   if (p.includes('/deleteJob/')) params.jobID = f.createdJobID;
   if (p.includes('/deleteJobCategory/')) params.jobCategoryID = f.createdCategoryID;
   if (p.startsWith('/billing-entities/work/')) params.transactionID = f.reclassTransactionID;
   if (p.includes('/deleteInvoice/')) params.invoiceID = 91002;
   if (p.includes('/deleteRetainer/')) params.retainerID = f.unusedRetainerID;
   if (p.includes('/deleteJobType/')) params.jobTypeID = f.createdTypeID;
   if (p.includes('/deleteWorkDescription/')) params.workDescriptionID = f.createdDescriptionID;
   if (p.includes('/deleteUser/')) params.userID = 90012;
   if (/^\/billing-review\/(pending|weekly|pre-invoice)\//.test(p)) Object.assign(query, { start: '2025-01-01', end: date, customerId: customer });
   if (p.startsWith('/analytics/clientWork/')) Object.assign(query, { customers: String(customer), start: '2025-01-01', end: date });
   if (p.includes('/preBillChecks/')) Object.assign(query, { customerIds: customer, entityIds: entityId });
   if (p.includes('/open-obligations') || p === '/credits') Object.assign(query, scope);
   if (p.startsWith('/invoices/drafts/') || p.startsWith('/billing-rules/') || p === '/recurringCustomer/due') query.entityId = entityId;
   if (p.includes('/downloadFile/')) query.fileLocation = f.invoiceFile;
   if (p.includes('/file-preview/') || p.includes('/pending-payments/file/')) query.fileName = 'matrix.pdf';
   if (p.includes('/download/by-name/')) Object.assign(query, { ownerUserID: f.trackerOwner, timesheetName: f.trackerName });
   if (p.includes('/history/download/')) query.key = f.trackerKey;
   if (p.includes('/ai-monitoring/rows/')) query.metric = 'calls';
   if (p.includes('/fetchTimesheetsByMonth/')) Object.assign(query, { month: 1, year: 2025 });
   if (p.includes('/billing-entities/balances')) query.customerId = customer;
   if (p.startsWith('/time-tracking/') && p.includes('/upload/') && !p.includes('/template/')) query.ownerUserID = 90011;
   if (p.includes('/history/download/')) params.userID = 90011;
   if (p.includes('/applications/:applicationID/')) {
      params.receiptID = f.correctionReceiptID;
      params.applicationID = f.correctionApplicationID;
   }
   if (p.startsWith('/payments/receipts/:receiptID/') && !p.includes('/applications/')) {
      params.receiptID = p.endsWith('/cancellations') ? f.cancelReceiptID : f.bouncedReceiptID;
   }
   if (p.includes('/invoices/:invoiceID/exceptions')) params.invoiceID = f.exceptionInvoiceID;
   if (p.endsWith('/credit-memos') && method === 'POST') params.invoiceID = f.memoInvoiceID;
   if (p.includes('/void-rebill')) params.invoiceID = f.voidInvoiceID;
   if (p.includes('/invoices/drafts/') && p.includes('/discard/')) params.draftId = f.discardDraftID;
   if (p.includes('/pending-payments/approve/:paymentID/')) return { ...result, expected: 410 };
   if (method === 'GET') return result;

   if (p.includes('/createCustomer/') || p.includes('/updateCustomer/')) {
      const label = 'Matrix client ' + uuid().slice(0, 8);
      return set({ customer: { customerName: label, customerBusinessName: label, customerEmail: 'client@matrix.test',
         customerStreet: '12 Test St', customerCity: 'Phoenix', customerState: 'AZ', customerZip: '85001',
         isCustomerActive: true, isCommercialCustomer: true, isCustomerBillable: true, isCustomerRecurring: false,
         isCustomerPhysicalAddress: true, isCustomerBillingAddress: true, isCustomerMailingAddress: true,
         isCustomerAddressActive: true, ...idForUpdate('customerID', f.createdCustomerID),
         ...idForUpdate('customerInfoID', f.customerInfoID) } }, 'customer');
   }
   if (p.includes('/deleteCustomer/')) params.customerID = f.createdCustomerID;
   if (/\/(create|update)Transaction\//.test(p)) return set({ entityId, transaction: {
      ...transaction(date), ...idForUpdate('transactionID', f.transactionID) } }, 'transaction');
   if (p.includes('/deleteTransaction/')) return set({ transaction: { transactionID: f.transactionID, customerID: customer } }, 'transaction');
   if (p.includes('/reversePayment/')) return { ...result, required: 'payment', expectedReversalAmount: f.paymentAmount,
      body: { entityId, payment: { paymentID: f.paymentID, reason } } };
   if (p.includes('/deletePayment/')) return set({ entityId, payment: { paymentID: f.reversalPaymentID } }, 'payment');
   if (/\/(create|update)Payment\//.test(p)) return { ...set({ entityId, payment: {
      customerID: 91107, unitCost: f.paymentAmount, transactionDate: date, formOfPayment: 'Cash', paymentReferenceNumber: 'Matrix',
      ...(method === 'POST' ? { selectedInvoiceID: f.paymentInvoiceID } : { paymentID: f.paymentID }) } }, 'payment'), ...signedOnCreate };
   if (/\/(create|update)Retainer\//.test(p)) return { ...set({ entityId, retainer: { customerID: customer, unitCost: 50,
      typeOfHold: 'Retainer', formOfPayment: 'Cash', displayName: reason, ...idForUpdate('retainerID', f.retainerID) } }, 'retainer'), ...signedOnCreate };
   if (p.includes('/deleteWriteOffs/')) return set({ writeOff: { writeoffID: f.writeOffID } }, 'writeOff');
   if (/\/(create|update)WriteOffs\//.test(p)) return { ...set({ entityId, writeOff: { customerID: customer, unitCost: 5,
      writeoffReason: reason, selectedDate: date, ...idForUpdate('writeoffID', f.writeOffID) } }, 'writeOff'), ...signedOnCreate };
   if (p.includes('/events/') && p.startsWith('/retainers/')) return set({ kind: 'refund', date, amount: 10, method: 'cash', reference: 'Matrix', reason }, 'amount');
   if (p.includes('/createJob/') || p.includes('/updateJob/')) return set({ job: { customerID: customer,
      jobTypeID: method === 'POST' ? 900203 : 900201, quoteAmount: 0, agreedJobAmount: 10, isJobComplete: false,
      ...idForUpdate('customerJobID', job) } }, 'job');
   if (/\/(create|update)JobCategory\//.test(p)) return set({ jobCategory: { category: reason,
      customerJobCategoryID: f.jobCategoryID, selectedNewJobCategory: reason, isJobCategoryActive: true, isActive: true } }, 'jobCategory');
   if (/\/(create|update)JobType\//.test(p)) return set({ jobType: { customerJobCategory: 90001, jobDescription: reason,
      estimatedStraightTime: 12, bookRate: 75, isActive: true, ...idForUpdate('jobTypeID', f.jobTypeID) } }, 'jobType');
   if (/\/(create|update)WorkDescription\//.test(p)) return set({ workDescription: {
      generalWorkDescription: reason, estimatedTime: 12, isGeneralWorkDescriptionActive: true,
      ...idForUpdate('generalWorkDescriptionID', f.workDescriptionID) } }, 'workDescription');
   if (/\/(create|update)Quote$/.test(p)) return set({ entityId, quote: { customer_id: customer, customer_job_id: job,
      amount_quoted: 15, is_quote_active: true, notes: reason, ...idForUpdate('customer_quote_id', f.quoteID) } }, 'quote');
   if (/\/(create|update)User\//.test(p)) return set({ user: { userEmail: method === 'POST' ? 'new@matrix.test' : 'bob+test@example.com',
      userDisplayName: 'Matrix User', role: 'Fixture', billingRate: 75, costRate: 25, accessLevel: 'User', ...idForUpdate('userID', 90012) } }, 'user');
   if (p.includes('/account/automations/')) return set({ automationKey: 'thursday_reminder_emails', isEnabled: false }, 'automationKey');
   if (p.endsWith('createAccount')) return set({ account: { account_name: 'Matrix practice', account_type: 'business',
      account_street: '12 Test St', account_city: 'Phoenix', account_state: 'AZ', account_zip: '85001' } }, 'account');
   if (p.endsWith('updateAccount')) return set({ account: { account_id: 9001, account_statement: reason } }, 'account');
   if (p.includes('rateAgreement')) return set({ customerId: customer, year: Number(date.slice(0, 4)), agreedRate: 150, notes: reason }, 'agreedRate');
   if (p === '/billing-entities/cutover') return set({ positions: [{ positionId: f.positionID, sourceHash: f.positionHash,
      slices: [{ entityId: f.destinationID, amount: 20 }] }], reason }, 'positions');
   if (p === '/billing-entities/cutover/amendment') return { ...set({ manifestHash: f.manifestHash, reason }, 'manifestHash'),
      ...(f.cutoverAlreadyInUse ? { expected: 409, label: 'cutover already in use' } : {}) };
   if (p.startsWith('/billing-entities/work/')) return set({ entityId: f.destinationID, expectedSourceHash: f.workHash, reason }, 'expectedSourceHash');
   if (p.startsWith('/billing-entities/review/')) return set({ entityId, expectedSourceHash: f.reviewHash, reason }, 'expectedSourceHash');
   if (p === '/billing-entities') return set({ name: 'Matrix entity', legal_name: 'Matrix LLC', invoice_prefix: 'MTX', reason }, 'name');
   if (p === '/billing-entities/:entityID') return set({ name: 'Matrix billing', expectedVersion: f.entityVersion, reason }, 'expectedVersion');
   if (p.endsWith('/aliases')) return set({ alias: 'Matrix alias', reason }, 'alias');
   if (p.includes('/aliases/:aliasID')) return set({ reason }, 'reason');
   if (p.endsWith('/logo')) return set({ expectedVersion: f.entityVersion, reason, base64: PNG }, 'base64');
   if (p.includes('/billing-rules/')) {
      if (p.includes('/category/')) return set({ categoryId: 90001, billingEntityId: entityId, reason }, 'categoryId');
      if (p.includes('/entity/')) return set({ entityId, billingIncrementMinutes: 6, reason }, 'entityId');
      if (p.includes('/recheck/')) return set({ entityId, reason, dryRun: true }, 'dryRun');
      return set({ entityId, subjectKind: 'work_description', subjectId: 90031, isBillable: true, reason }, 'subjectId');
   }
   if (p.includes('/recurringCustomer/plans')) return set({ ...scope, description: reason, frequency: 'Monthly',
      billDay: 1, startDate: date.slice(0, 8) + '01', active: true, amount: 25, reason, ...idForUpdate('expectedVersion', f.planVersion) }, 'amount');
   if (/\/(create|update)RecurringCustomer/.test(p)) return set({ entityId, recurringCustomer: { customerID: 900102,
      billingCycle: 1, startDate: date, recurringAmount: 20, subscriptionFrequency: 'Monthly', isActive: true,
      ...idForUpdate('recurringCustomerID', f.recurringCustomerId) } }, 'recurringCustomer');
   if (p.includes('/recurringCustomer/prepare')) return set({ entityId, customerIds: [customer], reason }, '');
   if (p.includes('/catch-up')) return set({ expectedVersion: f.planVersion, action: 'generate', reason }, 'expectedVersion');
   if (p.endsWith('/skip') && p.includes('/occurrences/')) return set({ reason, expectedVersion: f.occurrenceVersion }, 'reason');
   if (p.includes('/occurrences/')) return set({ amount: 12, description: reason, reason, expectedVersion: f.occurrenceVersion }, 'reason');
   if (p.includes('/createInvoice/')) return set(invoice(f, customer, false), 'invoiceConfiguration');
   if (p.startsWith('/invoices/drafts/')) {
      if (p.includes('/send/')) return set({ draftIds: [f.draftId] }, 'draftIds');
      if (p.includes('/discard/')) return set({ reason }, 'reason');
      if (p.includes('/approve/')) return result;
      return set({ entityId, customerIds: [91105, 91106], workThroughDate: date }, 'customerIds');
   }
   if (p.startsWith('/time-tracker-staff/')) {
      if (method === 'POST') return set({ userIds: [f.queryUserID] }, 'userIds');
      if (method === 'PUT') return set({ isActive: true }, 'isActive');
   }
   if (p.includes('/records') && p.startsWith('/auditRecord/')) return set({ recordType: 'full_evidence' }, '');
   if (/^\/(account-audit|accountAudit)\/run\//.test(p)) return set({ customer_ids: [customer], notes: reason }, 'customer_ids');
   if (p.includes('/acknowledge/')) return set({ reason }, 'reason');
   if (p.startsWith('/notifications/') || p.startsWith('/auth/')) return result;
   if (p.includes('/duplicates/scan/')) return set({ reason }, 'reason');
   if (p.includes('/duplicates/:duplicateID')) return set({ reason, action: 'dismiss' }, 'reason');
   if (p.startsWith('/duplicates/')) return set({ kind: 'transaction', recordId: f.transactionID, canonicalId: f.secondTransactionID, reason }, 'recordId');
   if (p === '/payments/receipts') return set({ ...scope, amount: 15, date, method: 'check', reference: 'Matrix-held', allocations: [],
      reason, ledgerFingerprint: f.fingerprint }, 'amount');
   if (p.startsWith('/payments/receipts/')) return set({ ...(!p.endsWith('/exceptions') && !p.endsWith('/resolve') ? { date } : {}), reason, ledgerFingerprint: f.receiptFingerprint,
      ...(p.endsWith('/exceptions') ? { condition: 'bounced_check' } : {}),
      ...(p.endsWith('/resolve') ? { action: 'roll_forward' } : {}),
      ...(p.endsWith('/correct') ? { obligationId: f.correctionTargetID, amount: 10 } : {}) }, 'reason');
   if (p.includes('/void-rebill')) return set({ entityId, replacementEntityId: entityId, date, reason,
      lines: [{ description: reason, amount: 120 }], ...(p.endsWith('/preview') ? {} : { previewFingerprint: f.previewFingerprint }) }, 'lines');
   if (p === '/credit-memos/:memoID/reversals') return set({ entityId, reason, date, ledgerFingerprint: f.fingerprint }, 'ledgerFingerprint');
   if (p.endsWith('/credit-memos') || p.endsWith('/refunds'))
      return set({ entityId, amount: 5, reason, date, method: 'cash', ledgerFingerprint: f.fingerprint }, 'ledgerFingerprint');
   if (p.includes('/exceptions/:exceptionID/reverse/')) return result;
   if (p.includes('/exceptions/:exceptionID/resolve/')) return set({ action: 'roll_forward' }, 'action');
   if (p.startsWith('/invoices/:invoiceID/exceptions')) return set({ reason, condition: 'bounced_check', paymentIds: [f.exceptionPaymentID] }, 'reason');
   if (p === '/billing-entities/transfers') return set({ customerId: customer, amount: 5, sourceEntityId: entityId,
      destinationEntityId: f.destinationID, retainerId: f.retainerID, expectedSnapshotId: f.retainerSnapshotID, reason }, 'amount');
   if (p === '/credits/transfers') return set({ ...scope, amount: 5,
      sourceEntityId: entityId, destinationEntityId: f.destinationID, creditId: f.creditID, reason,
      ledgerFingerprint: f.fingerprint }, 'amount');
   if (p.includes('/billing-review/bulk/')) return set({ action: 'post_not_billable', entryIds: [91007], payload: {}, reason }, 'entryIds');
   if (p.includes('/billing-review/create-job-and-post/')) {
      params.timesheetEntryID = 91008;
      return set({ jobTypeId: 900204 }, 'jobTypeId');
   }
   if (p.includes('/billing-review/reprocess-with-overrides/')) {
      params.entryID = 91009;
      return set({ overrides: { customer_id: customer, customer_job_id: job, general_work_description_id: 90031, logged_for_user_id: 90011 } }, '');
   }
   if (p.includes('/billing-review/reprocess/')) return set({ mode: 'unprocessed', ids: [91010] }, '');
   if (p.includes('/timesheets/ai/kickoff/')) return set({ entry_ids: [91004] }, 'entry_ids');
   if (p.startsWith('/billing-review/:entryID/')) return set({ customer_id: customer, customer_job_id: job,
      general_work_description_id: 90031, transaction_date: date, logged_for_user_id: 90011, duration_minutes: 7,
      unit_cost: 150, is_transaction_billable: true }, 'customer_id');
   if (p.includes('/billing-review/transaction/')) return set({ updates: { detailed_work_description: reason } }, 'updates');
   if (p.includes('/time-tracking/template/upload/') || p.includes('/time-tracking/upload/')) {
      const template = p.includes('/template/');
      return { ...result, binary: template ? 'template' : 'tracker', headers: {
         'Content-Type': 'application/octet-stream', 'X-File-Name': template ? 'timetracker_matrix.xlsx' : 'matrix.xlsx',
         'X-File-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } };
   }
   if (p.includes('/template/delete/')) return set({ key: f.templateKey }, 'key');
   if (p.includes('/pending-payments/soft-delete/')) return result;
   if (p.includes('/pending-payments/approve/')) return set({ entityId, pendingPaymentId: f.pendingID, payment: { customerID: customer,
      unitCost: 5, formOfPayment: 'Cash', transactionDate: date, holdAsPrepayment: true } }, 'pendingPaymentId');
   if (p.includes('/pending-payments/upload/')) return { ...result, binary: 'pdf', headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Name': 'matrix.pdf', 'X-File-Type': 'application/pdf' }, expected: 403 };
   if (p.includes('/pending-payments/file/')) return set({ fileName: 'matrix.pdf' }, 'fileName');
   if (p.includes('/timesheets/moveToTransactions/')) return set({ entry: { ...transaction(date), timesheetEntryID: f.timesheetEntryID } }, 'entry');
   if (method === 'DELETE') return result;
   // Multi-stage operations can require an issued artifact, provider or
   // prior state transition. Do not mistake guessed payloads for valid data.
   return { ...result, skip: 'Requires a prepared ' + p.split('/').slice(1, 3).join('/') + ' workflow fixture.' };
}

function invoice(f, customerId, finalized) {
   return { entityId: f.entityID, invoiceConfiguration: {
      invoicesToCreate: [{ customer_id: customerId, showWriteOffs: false }],
      invoiceCreationSettings: { entityId: f.entityID, isFinalized: finalized, isCsvOnly: true, allowSameDayRebill: true,
         workThroughDate: today() } } };
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
module.exports = { requestFor, initialFixtures, transaction, invoice, today, protectedByRole, missingId };
