const { detectAndRedact } = require('./comprehend');
const { hasBusinessIndicator } = require('./fuzzyMatch');
const { isEligibleName, ROLE_WORDS, STOPLIST } = require('./piiGuard');

const PII_COLUMNS = ['business_name', 'company_name', 'first_name', 'last_name', 'customer_name', 'employee_name'];

const _normalize = s => (typeof s === 'string' ? s.normalize('NFKC').trim().replace(/\s+/g, ' ') : '');

// Staff directories and imported timesheets use both "First Last, CPA" and "Last, First".
const STAFF_SUFFIXES = new Set('cpa ea cfp mba esq esquire jr junior sr senior ii iii iv v cma cfa cgma cia cfe phd jd'.split(' '));
function stripNameSuffixes(name) {
   let bare = name.trim();
   while (bare) {
      const tail = /[\s,]+([^\s,]+)$/.exec(bare);
      if (!tail || !STAFF_SUFFIXES.has(tail[1].replace(/\./g, '').toLowerCase())) break;
      bare = bare.slice(0, tail.index);
   }
   return bare;
}
const staffNameParts = value => value.trim().split(/\s+/).filter(word => !ROLE_WORDS.has(word.toLowerCase()));

const _knownNamesFromCatalogs = (customerCatalog = [], employeeCatalog = []) => {
   const names = new Set();
   const add = value => {
      if (isEligibleName(value)) names.add(value.trim());
   };
   for (const c of customerCatalog) {
      if (!c) continue;
      [c.display_name, c.business_name, c.customer_name, c.first_name, c.last_name].forEach(add);
      const first = _normalize(c.first_name);
      const last = _normalize(c.last_name);
      if (first && last) add(`${first} ${last}`);
      // The customer directory stores individuals as "Last, First" or "First Last".
      if (c.is_commercial_customer === false && ![c.display_name, c.customer_name].some(hasBusinessIndicator)) {
         for (const name of [c.display_name, c.customer_name].filter(Boolean)) {
            const [before, after] = stripNameSuffixes(name).split(',');
            const words = before.split(/\s+/);
            add(after ? after.trim().split(/\s+/)[0] : words[0]);
            add(after ? stripNameSuffixes(before) : words.at(-1));
         }
      }
   }
   for (const e of employeeCatalog) {
      [e?.first_name, e?.last_name].forEach(add);
      const full = _normalize(e?.display_name);
      const [surnameOrFull, after] = stripNameSuffixes(full).split(',');
      const before = after ? stripNameSuffixes(surnameOrFull) : surnameOrFull;
      const ordered = after ? `${after.trim()} ${before}` : before;
      const wordsInName = ordered.toLowerCase().match(/\p{L}+/gu) || [];
      if (!wordsInName.some(word => !STOPLIST.has(word))) continue;
      add(full);
      add(ordered);
      const words = staffNameParts(before);
      const first = after ? staffNameParts(after)[0] : words[0];
      const last = after ? words.join(' ') : words.at(-1);
      [first, last].forEach(add);
   }
   return [...names];
};

const accountCaches = new WeakMap();
const NAME_CACHE_MS = 5 * 60 * 1000;

async function loadAccountKnownNames(db, accountId) {
   let cache = accountCaches.get(db);
   if (!cache) {
      cache = new Map();
      accountCaches.set(db, cache);
   }
   const key = String(accountId);
   const cached = cache.get(key);
   if (cached && cached.expires > Date.now()) return cached.names;

   const scope = { account_id: accountId };
   const names = Promise.all([
      db('customers').where(scope).select('display_name', 'business_name', 'customer_name', 'is_commercial_customer'),
      // time_tracker_staff references users. Include all users regardless of either active flag.
      db('users').where(scope).select('display_name')
   ]).then(([customers, users]) => Object.freeze(_knownNamesFromCatalogs(customers, users)));
   cache.set(key, { names, expires: Date.now() + NAME_CACHE_MS });
   try {
      return await names;
   } catch (err) {
      if (cache.get(key)?.names === names) cache.delete(key);
      throw err;
   }
}

// A row can contain names that are new to the account or specific to this upload.
function rowKnownNames(row) {
   // The staff parser below handles employee_name, including role-only display names.
   const fields = PII_COLUMNS.filter(k => k !== 'employee_name').map(k => _normalize(row[k])).filter(isEligibleName);
   return [...new Set([...fields, ..._knownNamesFromCatalogs([row], [{ display_name: row.employee_name }])])];
}

const redactRowForAi = async (row, customerCatalog = [], employeeCatalog = [], {
   resolvedCustomerId = null, resolvedUserId = null, ordinaryWords,
   knownNames = _knownNamesFromCatalogs(customerCatalog, employeeCatalog).concat(rowKnownNames(row))
} = {}) => {
   const mapping = {
      customerToken: resolvedCustomerId ? `CUSTOMER_${resolvedCustomerId}` : 'CUSTOMER_UNKNOWN',
      employeeToken: resolvedUserId ? `EMPLOYEE_${resolvedUserId}` : 'EMPLOYEE_UNKNOWN',
      resolvedCustomerId,
      resolvedUserId
   };

   const sanitized = {
      date: row.date || null,
      duration_minutes: typeof row.duration === 'number' ? row.duration : Number(row.duration) || null,
      category_freetext: row.category ? _normalize(row.category) : null,
      entity_token: mapping.customerToken,
      employee_token: mapping.employeeToken,
      notes: ''
   };

   for (const col of PII_COLUMNS) {
      if (col in sanitized) delete sanitized[col];
   }

   const notesIn = typeof row.notes === 'string' ? row.notes : '';
   const { redacted, usedComprehend, entities } = await detectAndRedact(notesIn, { accountId: row.account_id, knownNames, ordinaryWords });
   sanitized.notes = redacted;

   return { sanitized, mapping, redactionMeta: { usedComprehend, entities: entities.length } };
};

const unredactSuggestion = (suggestion, mapping = {}) => {
   if (!suggestion || typeof suggestion !== 'object') return suggestion;
   const out = { ...suggestion };
   if (out.suggested_customer_token && mapping.resolvedCustomerId) {
      out.suggested_customer_id = mapping.resolvedCustomerId;
      delete out.suggested_customer_token;
   }
   return out;
};

const containsAnyName = (haystack, names) => {
   if (!haystack || !names || !names.length) return false;
   const stack = String(haystack).toLowerCase();
   for (const name of names) {
      if (!name) continue;
      const norm = name.toLowerCase();
      if (norm.length < 2) continue;
      if (stack.includes(norm)) return true;
   }
   return false;
};

const assertNoPii = (serializedAiPayload, customerCatalog = [], employeeCatalog = []) => {
   const names = _knownNamesFromCatalogs(customerCatalog, employeeCatalog);
   const haystack = typeof serializedAiPayload === 'string' ? serializedAiPayload : JSON.stringify(serializedAiPayload);
   if (containsAnyName(haystack, names)) {
      throw new Error('PII leak detected in serialized payload');
   }
   return true;
};

module.exports = {
   loadAccountKnownNames,
   rowKnownNames,
   redactRowForAi,
   unredactSuggestion,
   assertNoPii,
   containsAnyName,
   PII_COLUMNS,
   _normalize,
   _knownNamesFromCatalogs
};
