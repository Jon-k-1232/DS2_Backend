const { positiveIntOrNull, ruleError } = require('../endpoints/payments/ledger-helpers');

const positiveInteger = value => (typeof value === 'number' || typeof value === 'string') && /^[0-9]+$/.test(value) &&
   positiveIntOrNull(value) !== null && Number(value) <= 2147483647;

// Ledger quantities can use four decimals. Currency amounts use cents.
function nonnegativeAmount(value, label, decimals = 2) {
   const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
   if (!Number.isFinite(n) || n < 0 || n > 99999999.99) {
      throw ruleError(`${label} must be a number between 0 and 99,999,999.99.`, 400);
   }
   if (n !== Number(n.toFixed(decimals))) throw ruleError(`${label} supports at most ${decimals} decimal places.`, 400);
   return n;
}

const booleanFilter = value => value === 'true' || value === 'false';
const textFilter = value => value.trim() !== '' && !value.includes('\0');

// Express can parse repeated and nested parameters as arrays or objects.
// Check the original scalar before the route converts it or applies defaults.
const validateQuery = rules => (req, res, next) => {
   for (const [key, validate] of Object.entries(rules)) {
      const value = req.query[key];
      if (value !== undefined && value !== '' && (typeof value !== 'string' || !validate(value))) {
         if (key === 'customerId') return res.status(400).json({ message: 'Invalid client ID.' });
         const message = ['page', 'limit'].includes(key) ? `Invalid pagination parameter: ${key}.` : `Invalid ${key}.`;
         return res.status(400).json({ message });
      }
   }
   next();
};

const requireObjectBody = (key, message = `${key} must be a non-empty object.`) => (req, res, next) => {
   const value = req.body?.[key];
   if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
      return res.status(400).json({ status: 400, message });
   }
   next();
};

module.exports = { positiveInteger, nonnegativeAmount, booleanFilter, textFilter, validateQuery, requireObjectBody };
