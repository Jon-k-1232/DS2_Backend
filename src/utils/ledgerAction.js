const { sendDatabaseError } = require('../serverResponses/errors');
const { ruleError } = require('../endpoints/payments/ledger-helpers');
const id = value => {
   if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) > 2147483647) throw ruleError('A positive record ID is required.', 400);
   return Number(value);
};
const text = (value, name, max, required = true) => {
   if (value == null && !required) return null;
   if (typeof value !== 'string' || value.includes('\0') || value.trim().length > max || (required && !value.trim())) throw ruleError(`${name} is required and must be at most ${max} characters.`, 400);
   return value.trim() || null;
};
const reason = value => text(value, 'Reason', 2000);
const record = value => {
   if (!value || typeof value !== 'object' || Array.isArray(value)) throw ruleError('Each allocation or charge line must be an object.', 400);
   return value;
};
// Transaction-local context for the account audit capture introduced next run.
const actionContext = (trx, actor, why) => trx.raw("SELECT set_config('ds2.actor_id', ?, true), set_config('ds2.reason', ?, true)", [String(actor), why]);
const operationFailure = 'The operation failed. No changes were saved. Please retry.';
const route = (fn, messages) => async (req, res) => {
   try { res.send({ status: 200, ...await fn(req) }); }
   catch (error) {
      if (sendDatabaseError(error, req, res, { 500: operationFailure, ...messages })) return;
      const status = ({ P0400: 400, P0403: 403, P0404: 404, P0409: 409 })[error.code] || error.statusCode || 500;
      res.status(status).send({ status, code: error.code, message: status === 500 ? operationFailure : error.message });
   }
};
module.exports = { id, text, reason, record, actionContext, route };
