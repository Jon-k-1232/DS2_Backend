const { CancelledError } = require('../utils/readCancellation');

function handleCancellation(err, req) {
   if (!(err instanceof CancelledError)) return false;
   console.debug('[http] Cancelled read', req.method, req.route?.path);
   return true;
}

const unableToCompleteRequest = (res, reason, code) => {
  res.send({
    message: reason,
    status: code
  });
};

const dataErrors = new Map([
   ['22P02', [400, 'A value is not valid for this field.']],
   ['23502', [400, 'A required value is missing.']],
   ['23503', [409, 'A related record is missing or still in use.']],
   ['23505', [409, 'A record with these values already exists.']],
   ['23514', [400, 'A value is not allowed for this field.']],
   ['22001', [400, 'A value is too long for this field.']],
   ['22003', [400, 'A number is too large for this field.']],
   ['22007', [400, 'Enter a valid date or time.']],
   ['22008', [400, 'Enter a valid date or time.']]
]);

const serverFailure = { status: 500, message: 'An unexpected error occurred.' };

function requestField(req, column) {
   if (typeof column !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(column)) return;
   const camel = column.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
   // CRUD forms wrap the edited record in an object such as workDescription.
   const containers = [req.params, req.query, req.body, ...Object.values(req.body || {})];
   for (const container of containers) {
      if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
      for (const name of [column, camel]) {
         if (Object.hasOwn(container, name)) return name;
      }
   }
}

// Only application-authored trigger messages may cross the HTTP boundary.
// A P04xx code alone does not make the query text or arbitrary diagnostics safe.
const publicTriggerMessages = new Set([
   'A generated plan keeps its client, business and calendar; end it and create a new plan',
   'A reason is required when changing the employee on work',
   'AR client not found in this account',
   'AR invoice belongs to another client or business',
   'An active default business is required',
   'An issued number prefix is permanent',
   'Application exceeds open obligation',
   'Application exceeds the historical invoice balance. Reduce the allocation and hold any remaining cash as credit.',
   'Application predates its obligation',
   'Audit chain can only be written by capture triggers',
   'Audit evidence is append-only',
   'Audited records cannot change account',
   'Billing entity is inactive',
   'Billing entity not found in this account',
   'Billing entity not found in this account.',
   'Choose a billing entity',
   'Credit is unavailable for this amount or date',
   'Credit use must exactly match its own application',
   'Cutover consumption belongs to another account, client or business',
   'Cutover source ownership or evidence changed',
   'Default job type must belong to this account and not to another business.',
   'Draft approval or statement scope mismatch',
   'Draft membership or ownership changed',
   'Entity reclassification requires a reason',
   'Frozen draft or invalid transition',
   'Frozen integrity flag or invalid transition',
   'Integrity flag resolver is not in this account',
   'Integrity flag scope mismatch',
   'Integrity flags cannot be deleted',
   'Invalid rule subject kind.',
   'Invoice numbering cannot move backwards or change business',
   'Issued invoice evidence is immutable',
   'Only a recurring fee may omit staff or a work catalog selection',
   'Only admins can reclassify work',
   'Opening slices must equal the source balance, with the same sign',
   'Receipt application is immutable; correct it through its receipt before finalization',
   'Receipt applications and available credit must reconcile to the complete receipt',
   'Receipt applications, available credit and money returned must reconcile to the complete receipt',
   'Recurring charge scope mismatch',
   'Recurring occurrence identity and issued or skipped periods are locked',
   'Recurring periods cannot be deleted; skip with a reason',
   'Recurring plan scope mismatch',
   'Retainer event history is immutable; record a new adjustment',
   'Reversal predates its application',
   'Reverse the complete original application',
   'Reverse the complete original credit event in its own scope',
   'Rule subject not found in this account.',
   'Statement drafts cannot be deleted',
   'The original cutover source is immutable; append a business snapshot',
   'The record belongs to another billing entity',
   'This business has open balances or held funds',
   'Tracker source belongs to another account',
   'Transferred credit is immutable; append a reasoned event',
   'Uploaded tracker minutes are immutable',
   'Use recurring charge actions',
   'Use recurring charge edit or skip before finalize; issued charges are locked',
   'Work source is immutable'
]);

function triggerMessage(err) {
   const message = (err.message || '').split(' - ').pop();
   if (publicTriggerMessages.has(message)) return message;
   if (/^Entity cannot change on sent invoice [A-Za-z0-9.-]+$/.test(message)) return message;
   if (/^Selected \w+ belongs to another client or entity$/.test(message)) {
      return 'The selected record belongs to another client or entity';
   }
   return 'The requested change could not be completed.';
}

function databaseFailure(err, req = {}) {
   if (!err) return;
   if (err.code === 'SENT_INVOICE_LOCKED') {
      return { status: 409, code: err.code, message: invoiceLockMessage(err) || 'This invoice has been sent and is locked.' };
   }
   const known = dataErrors.get(err.code);
   if (known) {
      const [status, message] = known;
      const field = err.column !== err.table && err.column !== err.constraint ? requestField(req, err.column) : undefined;
      return field ? { status, message, field } : { status, message };
   }
   // These application-defined SQLSTATEs also occur on service-level refusals.
   // Only a driver error (or a Knex-prefixed copy) needs replacing here.
   if (/^P04(00|03|04|09)$/.test(err.code)) {
      if (!err.severity && !/ - /.test(err.message)) return;
      const status = Number(err.code.slice(2));
      const lock = invoiceLockMessage(err);
      if (lock) return { status: 409, code: 'SENT_INVOICE_LOCKED', message: lock };
      return { status, code: err.code, message: triggerMessage(err) };
   }
   // pg supplies SQLSTATE for server errors. Knex compilation and pool
   // failures can occur before PostgreSQL receives a statement.
   const origin = err.stack?.split('\n', 2)[1] || '';
   const driverFrame = /node_modules[/\\](?:pg|pg-pool|pg-protocol|knex)[/\\]/.test(origin);
   if (driverFrame || (err.severity && err.code) || /^(?:[0-9][A-Z0-9]|XX|HV|P0|F0)[A-Z0-9]{3}$/.test(err.code) ||
       /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND)$/.test(err.code) ||
       /^(?:select\s.+?\sfrom\s|insert into\s|update\s.+?\sset\s|delete from\s|invalid input syntax for type |duplicate key value violates |relation ".+" does not exist)/is.test(err.message) ||
       /^(?:Undefined binding\(s\) detected|Knex: Timeout acquiring a connection)/.test(err.message)) return serverFailure;
}

function invoiceLockMessage(err) {
   if (!['P0409', 'SENT_INVOICE_LOCKED'].includes(err.code)) return;
   return err.message?.match(/\blocked: part of sent invoice [\w.-]+$/)?.[0];
}

// Legacy routers also handle business-rule refusals locally. Consume only a
// database failure here so those contracts and successful writes stay intact.
function sendDatabaseError(err, req, res, messages = {}) {
   if (handleCancellation(err, req)) return true;
   const body = databaseFailure(err, req);
   if (!body) return false;
   console.error(err);
   let response = body;
   if (body === serverFailure && messages[500]) response = { ...body, message: messages[500] };
   else if (Object.hasOwn(messages, err.code)) response = { ...body, code: err.code, message: messages[err.code] };
   res.status(body.status).send(response);
   return true;
}

// These legacy lookups report unexpected failures inside a successful HTTP
// transport. Keep actionable database refusals on their mapped HTTP status.
function sendLegacyReadError(err, req, res, fallback) {
   console.error(err);
   const failure = databaseFailure(err, req);
   if (failure && failure.status < 500) return res.status(failure.status).send(failure);
   return res.send({ status: 500, message: fallback });
}

function errorHandler(err, req, res, next) {
   if (handleCancellation(err, req)) return;
   if (res.headersSent) return next(err);
   console.error(err);
   const failure = databaseFailure(err, req);
   if (failure) return res.status(failure.status).send(failure);
   if (/^P04(00|03|04|09)$/.test(err.code)) {
      const status = Number(err.code.slice(2));
      const lock = invoiceLockMessage(err);
      return res.status(status).send({ status, code: lock ? 'SENT_INVOICE_LOCKED' : err.code,
         message: lock || triggerMessage(err) });
   }
   const status = err.statusCode || err.status;
   if (Number.isInteger(status) && status >= 400 && status < 500) {
      // Body parser exceptions may include a fragment of the submitted body.
      const message = err.type === 'entity.parse.failed' ? 'Invalid JSON in request body.' : err.message;
      return res.status(status).send({ status, message: message || 'Invalid request.' });
   }
   return res.status(500).send({ message: 'Server error' });
}

module.exports = { unableToCompleteRequest, databaseFailure, sendDatabaseError, sendLegacyReadError, errorHandler, invoiceLockMessage };
