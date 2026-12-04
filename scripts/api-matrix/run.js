'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const inventory = require('../../docs/platform/api-inventory.json');
const { requestFor, initialFixtures, transaction, invoice, today, protectedByRole, missingId } = require('./cases');
const root = path.resolve(__dirname, '../..');
const byKey = new Map(inventory.map(r => [r.method + ' ' + r.path, r]));
const reportDir = path.resolve(process.env.MATRIX_REPORT_DIR || root);
const uuid = () => crypto.randomUUID();
const keyOf = r => r.method + ' ' + r.path;

function target(env) {
   if (/^prod(?:uction)?$/i.test(String(env.NODE_ENV).trim()) || (env.MATRIX_ACCOUNT_ID ?? '9001') !== '9001' ||
       (env.MATRIX_FOREIGN_ACCOUNT_ID ?? '9002') !== '9002') throw Error('Only synthetic accounts 9001 and 9002 in a local test backend are supported.');
   // The launcher owns every connection setting. Reject ambiguous inherited
   // libpq settings before issuing even the HTTP identity challenge.
   const hosts = ['DB_HOST', 'DB_DEV_HOST', 'DB_PROD_HOST', 'DATABASE_HOST', 'PGHOST', 'PGHOSTADDR'];
   const localHost = /^(?:127\.0\.0\.1|localhost|::1|\/tmp\/ds2-api-matrix\.[a-zA-Z0-9]+)$/;
   const matrixDb = /^(?:ds2_matrix|ds2_probe_[a-f0-9]{16})$/;
   if (hosts.some(k => env[k] && !localHost.test(env[k])) ||
       ['DATABASE_NAME', 'PGDATABASE'].some(k => env[k] && !matrixDb.test(env[k])) ||
       ['DATABASE_URL', 'PGSERVICE', 'PGSERVICEFILE', 'DS2_ENV_FILE'].some(k => env[k])) {
      throw Error('Only synthetic local database settings are supported. Use local.sh in a clean shell.');
   }
   const raw = env.API_BASE ?? 'http://127.0.0.1:8003';
   if (!/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?\/?$/.test(raw)) throw Error('API_BASE must be a literal IPv4 loopback HTTP origin.');
   return new URL(raw);
}

function resourcePath(route, spec, fallback = false) {
   const pathname = route.path.replace(/:(\w+)/g, (_, k) => {
      const v = spec.params[k] ?? (fallback ? missingId : undefined);
      if (v == null) throw Error('Missing path fixture ' + k);
      return encodeURIComponent(v);
   }).replace('*', 'retired');
   const search = new URLSearchParams(Object.entries(spec.query || {}).filter(([, v]) => v !== undefined));
   return pathname + (search.size ? '?' + search : '');
}

// Native HTTP neither follows redirects nor uses a system HTTP proxy. It also
// permits checking Express's global JSON parser on methods without a body contract.
function exchange(base, method, url, headers, body) {
   return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: base.port || 80, method, path: url,
         agent: false, signal: AbortSignal.timeout(headers['X-Matrix-Isolate'] ? 240000 : 60000), headers: { ...headers,
            ...(body == null ? {} : { 'Content-Length': Buffer.byteLength(body) }) } }, res => {
         const chunks = [];
         let count = 0;
         res.on('data', chunk => {
            count += chunk.length;
            if (count > 32 * 1024 * 1024) req.destroy(Error('Response limit'));
            else chunks.push(chunk);
         });
         res.on('error', reject);
         res.on('end', () => {
            const bytes = Buffer.concat(chunks);
            const type = res.headers['content-type'] || '';
            const binary = /pdf|octet-stream|zip|image|spreadsheet/.test(type);
            const raw = binary && res.statusCode < 400 ? '' : bytes.toString('utf8');
            let data;
            try { data = JSON.parse(raw); } catch { /* CSV, text, binary or invalid JSON. */ }
            resolve({ fixtureError: res.headers['x-matrix-fixture-error'] === '1', status: res.statusCode, data, raw, binary, type, bytes: count });
         });
      });
      req.on('error', reject);
      req.end(body);
   });
}

const actors = {
   admin: [90098, 'superadmin+test@example.com', 9001, 'super admin'],
   user: [90011, 'eliza+test@example.com', 9001, 'user'],
   foreign: [90021, 'admin+foreign@example.test', 9002, 'admin']
};
function token(role, signingKey) {
   const [user_id, subject] = actors[role];
   return jwt.sign({ user_id }, signingKey, { subject, expiresIn: '10m', algorithm: 'HS256' });
}

const postgresError = /\b(?:postgres(?:ql)?|sqlstate|knex|invalid input syntax|duplicate key value|foreign key constraint|null value in column|syntax error at or near|value too long for type|integer out of range|date\/time field value out of range|out of range for type|numeric field overflow|division by zero|violates check constraint|permission denied for (?:table|relation)|invalid byte sequence|[\w]+_(?:pkey|fkey))\b|\b(?:relation|column|constraint)\s+\\?["']|"(?:code|sqlstate)"\s*:\s*"(?:22|23|42|XX)[A-Z\d]{3}"/i;
const sqlStatement = /\b(?:insert\s+into|delete\s+from|(?:alter|create|drop)\s+table|update\s+[\w"\\.]+\s+set)/i;
const selectFrom = /\bselect\s+([\w"'\\.,*()$\s]{1,256}?)\sfrom\s+(\\?"|[a-z_][\w$]*(?:\.[a-z_][\w$]*)?)/gi;
const selectFollowUp = /^(?:\s+(?:as\s+)?[a-z_][\w$]*)?(?:\s*;|\s+(?:where|(?:(?:left|right|full)(?:\s+outer)?\s+|(?:inner|cross)\s+)?join|group\s+by|order\s+by|limit|having|offset|union)\b)/i;
const selectColumns = /^(?:\*|[a-z_][\w$]*\.(?:[a-z_][\w$]*|\*)|[a-z_][\w$]*(?:\s*,\s*[a-z_][\w$]*)+)$/i;
const stackTrace = /\bat\s+(?:async\s+)?(?:(?:[^\s()]+\s+)?\()?[^\s()]+\.(?:js|mjs|cjs|ts):\d+:\d+\b|\bnode_modules\/|"(?:stack|stacktrace|routine|sqlstate)"\s*:|\b(?:TypeError|ReferenceError|RangeError):/i;
function hasDiagnosticLeak(text) {
   if (postgresError.test(text) || sqlStatement.test(text) || stackTrace.test(text)) return true;
   // Raw JSON responses can contain escaped whitespace between SQL tokens.
   const sqlText = text.replace(/\\[nrt]/g, ' ');
   for (const match of sqlText.matchAll(selectFrom)) {
      const [statement, columns, table] = match;
      if (/[".]/.test(table) || selectColumns.test(columns.trim()) ||
          selectFollowUp.test(sqlText.slice(match.index + statement.length))) return true;
   }
   return false;
}
// Preserve a small diagnostic vocabulary. Never persist arbitrary strings from
// a server, including customer labels, quoted SQL values, emails and sessions.
const safeWords = new Set(('a an the is are or and of to in for on this that was could cannot not must be ' +
   'allowed missing required invalid valid unknown unable expired unauthorized forbidden access denied request ' +
   'account user customer client business entity payment amount id date number integer positive too long ' +
   'value expected found field fields body data error server internal please select choose enter try again ' +
   'invoice balance database available failed syntax violates constraint table column duplicate key from ' +
   'insert update delete select into where failed status supported exceeds limit changed refresh').split(/\s+/));
function excerpt(s) {
   return String(s || '').slice(0, 1000).replace(/[\w@.+/'"=-]+/g, word =>
      safeWords.has(word.toLowerCase()) ? word.toLowerCase() : '…').replace(/(?:…\s*){2,}/g, '… ').replace(/[^a-z\s…,!?]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}
function message(r) {
   const d = r.data;
   for (const v of [d?.message, d?.error?.message, d?.error, d?.detail, d?.errors?.[0]?.message, d?.errors?.[0], typeof d === 'string' ? d : null]) {
      if (typeof v === 'string' && v.trim()) return v;
   }
   return !d && !r.binary && !r.type.includes('json') ? r.raw : '';
}
function diagnose(r, expected) {
   const bad = [];
   const appStatus = Number(r.data?.status);
   if (r.status < 400 && r.data?.error && typeof r.data.error !== 'boolean') bad.push('error in success response');
   const error = r.status >= 400 || appStatus >= 400;
   const matches = expected === '2xx' ? r.status >= 200 && r.status < 300 :
      expected === '4xx' ? r.status >= 400 && r.status < 500 && ![401, 405, 429].includes(r.status) : r.status === expected;
   if (!matches) bad.push('unexpected HTTP status');
   if (r.status >= 500 || appStatus >= 500) bad.push('server error');
   if (r.status < 400 && appStatus >= 400) bad.push('error inside HTTP success envelope');
   if (r.status === 429) bad.push('rate limited');
   if (r.status < 400 && r.type.includes('text/html')) bad.push('unexpected HTML response');
   if (r.type.includes('json') && r.data === undefined) bad.push('invalid JSON response');
   if (error && (!/[a-z]{2}/i.test(message(r)) || /<html|<!doctype/i.test(message(r)))) bad.push('missing friendly error message');
   if (hasDiagnosticLeak(r.raw)) bad.push('SQL, Postgres diagnostic or stack trace exposed');
   return bad;
}

function missingFixtures(route, spec) {
   const names = [...route.path.matchAll(/:(\w+)/g)].map(m => m[1]).filter(k => spec.params[k] == null);
   function visit(obj, prefix) {
      for (const [k, v] of Object.entries(obj || {})) {
         if (v === undefined) names.push(prefix + k);
         else if (v && typeof v === 'object') visit(v, prefix + k + '.');
      }
   }
   visit(spec.query, 'query.');
   visit(spec.body, 'body.');
   return names;
}

function* invalidCases(route, spec, f) {
   yield ['malformed JSON', { ...spec, raw: '{', binary: undefined, headers: {} }, 400];
   if (route.auth.includes('enforceAccountId')) yield ['other fixture account in URL', { ...spec, params: { ...spec.params, accountID: 9002 } }, 403];
   if (spec.expected === 410 || spec.expected === 403) return;
   const idParams = [...route.path.matchAll(/:(\w+)/g)].map(m => m[1]).filter(k =>
      /id$/i.test(k) && !['userID','accountID'].includes(k) && spec.params[k] !== 0);
   for (const idParam of idParams) {
      for (const [label, v] of [['string for path ID', 'not-a-number'], ['fractional path ID', 2.5], ['nonexistent path ID', missingId]]) {
         yield [label + ' in ' + idParam, { ...spec, params: { ...spec.params, [idParam]: v } }, '4xx'];
      }
      const foreign = { customerID: 900211, jobTypeID: 900211, queryUserID: 90021, entityID: f.foreignEntityID }[idParam];
      if (foreign) yield ['other-account ' + idParam, { ...spec, params: { ...spec.params, [idParam]: foreign } }, '4xx'];
   }
   if (route.path.includes(':startDate')) yield ['bad path date', { ...spec, params: { ...spec.params, startDate: '2026-02-31' } }, '4xx'];
   if (spec.required) {
      const body = { ...spec.body };
      delete body[spec.required];
      yield ['missing ' + spec.required, { ...spec, body }, route.path === '/auth/google' ? 400 : '4xx'];
   } else if (spec.skip && !spec.disabled && route.method !== 'GET' && route.path !== '/auth/google') {
      yield ['missing workflow input', { ...spec, body: {} }, '4xx'];
   }
   if (route.path === '/recurringCustomer/prepare') {
      const { entityId, ...body } = spec.body;
      yield ['prepare across businesses', { ...spec, body }, '2xx'];
   }
   if (spec.binary) yield ['missing upload bytes', { ...spec, binary: undefined, raw: '', headers: spec.headers }, '4xx'];
   const changes = [];
   function fields(obj, keys = []) {
      for (const [k, v] of Object.entries(obj || {})) {
         const at = [...keys, k];
         if (v && typeof v === 'object') { fields(v, at); continue; }
         if (v == null) continue;
         if (k === 'entityId' && keys.length && spec.body.entityId != null) continue;
         // Only mutate inputs the handler owns. Ignore posted actor/account IDs
         // that the contract explicitly replaces with the authenticated identity.
         if (/^(?:entityId|sourceEntityId|destinationEntityId|writeoffID|selectedInvoiceID|customerID|customer_id|selectedJobID|customerJobID|loggedForUserID|subjectId|categoryId|customerJobCategory|jobTypeID|pendingPaymentId|paymentID|expectedVersion|billDay|estimatedStraightTime|estimatedTime)$/i.test(k)) {
            changes.push([at, 'wrong type', 'not-a-number'], [at, 'fractional integer', 2.5]);
            if (/^(?:customerID|customer_id|jobTypeID|loggedForUserID)$/i.test(k)) {
               changes.push([at, 'nonexistent ID', missingId], [at, 'other-account ID', /user/i.test(k) ? 90021 : 900211]);
            }
            if (['sourceEntityId', 'destinationEntityId', 'writeoffID'].includes(k)) changes.push([at, 'nonexistent ID', missingId]);
            if (['entityId', 'sourceEntityId', 'destinationEntityId'].includes(k) && f.foreignEntityID) changes.push([at, 'other-account ID', f.foreignEntityID]);
         } else if (k === spec.signedMoney) {
            // A negative entry is a credit here (see the case below), so probe the refusals that remain.
            changes.push([at, 'zero money', 0], [at, 'negative zero money', '-0.00'], [at, 'sub-cent negative money', '-1.005']);
            changes.push([at, 'wrong type', 'not-a-number']);
         } else if (/^(amount|unitCost|totalTransaction|bookRate|agreedRate|billingRate|costRate|recurringAmount|amount_quoted)$/i.test(k)) {
            changes.push([at, 'negative money', -0.01]);
            changes.push([at, 'wrong type', 'not-a-number']);
         } else if (/^(?:date|selectedDate|transactionDate|startDate|workThroughDate)$/.test(k)) {
            changes.push([at, 'bad calendar date', '2026-02-31']);
         } else if (/^(?:reference|reason|writeoffReason|customerName|account_name|jobDescription|generalWorkDescription|paymentReferenceNumber)$/.test(k)) {
            changes.push([at, 'oversize text', 'x'.repeat(8192)]);
         }
      }
   }
   fields(spec.body);
   if (spec.signedMoney && spec.body?.[spec.required]) {
      // Owner decision: the same amount entered as a negative stores one credit, never a reversal.
      const body = structuredClone(spec.body);
      body[spec.required][spec.signedMoney] = '-' + Number(body[spec.required][spec.signedMoney]).toFixed(2);
      yield ['negative entry is one credit in ' + spec.required + '.' + spec.signedMoney, { ...spec, body }, '2xx'];
   }
   if (spec.body?.transaction?.minutes === 7) {
      // These requests distinguish actual pricing validation from echoing the supplied total.
      const underbilled = { ...spec.body.transaction, quantity: 0.1, totalTransaction: spec.body.transaction.unitCost / 10 };
      yield ['7 minutes rounded down to 6', { ...spec, body: { ...spec.body, transaction: underbilled } }, '4xx'];
      changes.push([['transaction', 'totalTransaction'], 'total differs from hours times rate', spec.body.transaction.totalTransaction + 1]);
   }
   for (const [keys, label, value] of changes) {
      const body = structuredClone(spec.body);
      let parent = body;
      for (const k of keys.slice(0, -1)) parent = parent[k];
      parent[keys.at(-1)] = value;
      yield [label + ' in ' + keys.join('.'), { ...spec, body }, '4xx'];
   }
   if (route.path === '/payments/open-obligations' || route.path === '/credits') {
      for (const [label, patch] of [['missing customerId', { customerId: undefined }], ['bad date', { asOf: '2026-02-31' }],
         ['other-account customer', { customerId: 900211 }], ['nonexistent customer', { customerId: missingId }]]) {
         yield [label, { ...spec, query: { ...spec.query, ...patch } }, '4xx'];
      }
   }
   if (route.validation.some(s => /Pagination|lookupParams/i.test(s))) {
      yield ['fractional page', { ...spec, query: { ...spec.query, page: '1.5' } }, '4xx'];
   }
   if (route.path === '/auth/google') yield ['unrecognized fixture credential', { ...spec, body: { credential: 'invalid' } }, 401];
}

function mark(f, name, value) { if (value != null) f[name] = value; }
// Signed ledger amounts in docs/scenarios/02-retainers.md, 03-payments.md and
// 04-writeoffs.md. Check the changed row, not a similarly priced list entry.
function moneyCheck(route, spec, data) {
   const body = spec.body || {};
   const changed = data?.changed;
   const amountMatches = (value, wanted) => value != null && Number(value) === wanted;
   // A positive or negative entry stores the same negative credit.
   const credit = value => -Math.abs(Number(value));
   if (/\/(create|update|reverse)Payment\//.test(route.path)) {
      const expected = route.path.includes('/reversePayment/') ? spec.expectedReversalAmount : credit(body.payment.unitCost);
      if (!amountMatches(changed?.payments?.[0]?.payment_amount, expected)) return 'incorrect signed payment or reversal amount';
   } else if (/\/(create|update)WriteOffs\//.test(route.path)) {
      if (!amountMatches(changed?.writeoffs?.[0]?.writeoff_amount, credit(body.writeOff.unitCost))) return 'incorrect signed write-off amount';
   } else if (/\/(create|update)Retainer\//.test(route.path)) {
      const row = changed?.retainers?.[0];
      const stored = credit(body.retainer.unitCost);
      if (!amountMatches(row?.starting_amount, stored) || !amountMatches(row?.current_amount, stored)) return 'incorrect starting or current retainer credit';
   } else if (route.method === 'POST' && route.path === '/payments/receipts') {
      if (!amountMatches(data?.receipt?.amount, body.amount) || !amountMatches(data?.applied, 0) ||
          !amountMatches(data?.remainingCredit, body.amount)) return 'unallocated receipt must be held in full';
   }
}

function capture(r, d, f) {
   if (!d || r.method === 'DELETE') return;
   const p = r.path;
   if (p === '/time-tracker-staff/:accountID/:userID' && r.method === 'POST') {
      mark(f, 'staffID', d.staff?.find(row => Number(row.user_id) === f.queryUserID)?.id);
   }
   if (p === '/billing-entities' && r.method === 'POST') mark(f, 'destinationID', d.entity?.billing_entity_id);
   if (p === '/billing-entities/:entityID' || p.endsWith('/logo')) mark(f, 'entityVersion', d.entity?.version);
   if (p.endsWith('/aliases')) mark(f, 'aliasID', d.alias?.alias_id);
   if (p.includes('/createTransaction/')) mark(f, 'transactionID', d.changed?.transactions?.[0]?.transaction_id);
   if (p === '/billing-entities/cutover' && d.positions?.length) {
      mark(f, 'positionID', d.positions[0].position_id); mark(f, 'positionHash', d.positions[0].source_sha256);
   }
   if (p === '/billing-entities/cutover/amendment' && r.method === 'GET') {
      mark(f, 'manifestHash', d.manifestHash);
      f.cutoverAlreadyInUse = Boolean(d.applied) || Object.values(d.manifest.guards).some(Number);
   }
   if (p === '/billing-entities/review') {
      mark(f, 'entityReviewID', d.reviews?.[0]?.review_id); mark(f, 'reviewHash', d.reviews?.[0]?.sourceHash);
   }
   if (p === '/billing-entities/work/:transactionID') mark(f, 'workHash', d.transaction?.source_hash);
   if (p.includes('/createJob/')) {
      const jobs = d.changed?.jobs || d.accountJobsList?.activeJobData?.activeJobs || [];
      mark(f, 'createdJobID', jobs.find(row => Number(row.customer_id) === 900101 && Number(row.job_type_id) === 900203)?.customer_job_id);
   }
   if (p.includes('/createJobCategory/')) mark(f, 'createdCategoryID', d.jobCategoriesList?.activeJobCategoriesData?.activeJobCategories?.find(row => row.customer_job_category === 'Synthetic API matrix fixture')?.customer_job_category_id);
   if (p.includes('/createJobType/')) mark(f, 'createdTypeID', d.jobTypesList?.activeJobTypesData?.jobTypesData?.find(row => row.job_description === 'Synthetic API matrix fixture')?.job_type_id);
   if (p.includes('/createWorkDescription/')) mark(f, 'createdDescriptionID', d.workDescriptionsList?.activeWorkDescriptionsData?.workDescriptionsData?.find(row => row.general_work_description === 'Synthetic API matrix fixture')?.general_work_description_id);
   if (p.includes('/createCustomer/')) {
      const c = d.changed?.customers?.[0];
      mark(f, 'createdCustomerID', c?.customer_id);
      mark(f, 'customerInfoID', c?.customer_info_id);
   }
   if (p.includes('/createPayment/')) mark(f, 'paymentID', d.changed?.payments?.[0]?.payment_id);
   if (p.includes('/reversePayment/')) mark(f, 'reversalPaymentID', d.changed?.payments?.[0]?.payment_id);
   if (p.includes('/createWriteOffs/')) mark(f, 'writeOffID', d.changed?.writeoffs?.[0]?.writeoff_id);
   if (p.includes('/createRetainer/')) mark(f, 'retainerID', d.changed?.retainers?.[0]?.retainer_id);
   if (p.startsWith('/retainers/:retainerID/events/') && r.method === 'POST') mark(f, 'retainerSnapshotID', d.event?.snapshot_id);
   if (p.includes('/createQuote')) mark(f, 'quoteID', d.quote?.quotesData?.[0]?.customer_quote_id);
   if (p.includes('/createRecurringCustomer/')) mark(f, 'recurringCustomerId', d.recurringCustomersList?.activeRecurringCustomersData?.activeRecurringCustomers?.find(row => Number(row.customer_id) === 900102)?.recurring_customer_id);
   if (p.includes('/records') && r.method === 'POST') mark(f, 'auditRecordID', d.record?.record_id || d.record_id);
   if (p.endsWith('/plans') || p.endsWith('/plans/:planID')) {
      mark(f, 'planID', d.plan?.recurring_customer_id); mark(f, 'planVersion', d.plan?.version);
   }
   if (p.endsWith('/prepare')) { mark(f, 'occurrenceID', d.generatedPeriods?.[0]?.occurrenceId); if (f.occurrenceID) f.occurrenceVersion = 1; }
   if (p === '/recurringCustomer/occurrences/:occurrenceID' && r.method === 'PATCH') mark(f, 'occurrenceVersion', d.occurrence?.version);
   if (p.startsWith('/invoices/drafts/') && Array.isArray(d.drafts)) {
      mark(f, 'draftId', d.drafts.find(row => row.customerId === 91105)?.draftId);
      mark(f, 'discardDraftID', d.drafts.find(row => row.customerId === 91106)?.draftId);
   }
   if (p.includes('/invoices/:invoiceID/exceptions')) mark(f, 'exceptionID', d.exception?.exception_id || d.exception_id);
   if (p.endsWith('/credit-memos')) mark(f, 'memoID', d.memo?.memo_id);
   if (p.endsWith('/refunds')) mark(f, 'refundID', d.refund?.refund_id);
   if (p.endsWith('/reversals') && p.startsWith('/credit-memos/')) mark(f, 'reversalID', d.reversal?.reversal_id);
   if (p.endsWith('/void-rebill/preview')) mark(f, 'previewFingerprint', d.previewFingerprint);
   if (p.endsWith('/void-rebill')) mark(f, 'voidID', d.void?.void_id);
   if (p.includes('/run/')) mark(f, 'jobId', d.job_id);
   if (p.includes('/job/:jobId')) mark(f, 'auditID', d.results?.[0]?.audit_id);
   if (p.includes('/template/upload/')) mark(f, 'templateKey', d.storedKey);
   if (p.includes('/time-tracking/upload/')) {
      mark(f, 'trackerKey', d.storedKey); mark(f, 'trackerName', d.fileName); f.trackerOwner = 90011;
   }
   if (d.duplicate) mark(f, 'duplicateID', d.duplicate.duplicate_id);
   if (d.receipt) mark(f, 'receiptID', d.receipt.receipt_id);
   if (d.credit) mark(f, 'creditID', d.credit.credit_id);
   if (d.applications?.length) mark(f, 'applicationID', d.applications[0].application_id);
}

function priority(r) {
   const p = r.path;
   if (p === '/billing-entities/cutover/amendment') return r.method === 'GET' ? 0 : 1;
   if (p.endsWith('/logo')) return r.method === 'POST' ? 24 : 25;
   if (p.includes('/createInvoice/') && r.method === 'POST') return 22;
   if (p.endsWith('/credit-memos') && r.method === 'POST') return 27;
   if (p.includes('/drafts/') && r.method === 'POST' && !p.includes('/approve/') && !p.includes('/send/') && !p.includes('/discard/')) return 32;
   if (p.includes('/drafts/') && r.method === 'GET') return 33;
   if (p.endsWith('/cutover') && r.method === 'POST') return 40;
   if (p.includes('/occurrences/') && r.method === 'PATCH') return 31;
   if (p.includes('/occurrences/') && p.endsWith('/skip')) return 32;
   if (p.endsWith('/catch-up')) return 34;
   if (p.includes('/credit-memos/reversals/') || p.startsWith('/invoice-voids/') || p.startsWith('/refunds/')) return 85;
   if (p.includes('/invoices/:invoiceID/exceptions/')) return p.includes('/resolve/') ? 52 : p.includes('/reverse/') ? 46 : 35;
   if (p.includes('/payments/reversePayment/')) return 69;
   if (p.startsWith('/time-tracker-staff/') && r.method === 'POST') return 15;
   if (p === '/billing-entities/work/:transactionID' && r.method === 'POST') return 31;
   if (p.includes('/billing-review/transaction/')) return 32;
   if (p.includes('/updateRetainer/')) return 19;
   if (p.startsWith('/retainers/:retainerID/events/') && r.method === 'POST') return 28;
   if (p.startsWith('/recurringCustomer/plans/:planID') && r.method === 'PATCH') return 16;
   if (p.startsWith('/credit-memos/:recordID') || p.startsWith('/credits/:creditID/refundable')) return 33;
   if (r.method === 'DELETE') return 90;
   if (p.includes('/delete') || p.includes('/discard/') || p.endsWith('/cancellations') || p.endsWith('/void-rebill')) return 80;
   if (r.method === 'POST' && (/\/create[A-Z]|\/template\/upload\/|\/time-tracking\/upload\/|\/run\/|\/records$|\/plans$/.test(p) ||
       ['/billing-entities', '/payments/receipts'].includes(p))) return 10;
   if (p.includes('/prepare') || p.endsWith('/aliases') || p.includes('/drafts/:accountID') || p.endsWith('/credit-memos')) return 20;
   if (p.endsWith('/void-rebill/preview') || p.includes('/approve/') || p.endsWith('/exceptions')) return 35;
   if (p.endsWith('/reversals')) return 45;
   if (p.includes('/resolve') || p.includes('/send/')) return 50;
   return 30;
}

const binaryFiles = {
   tracker: 'test/fixtures/timetrackers/clean.xlsx',
   template: 'src/endpoints/timeTracking/assets/neutral-template.xlsx'
};

async function matrix(env, report) {
   const base = target(env);
   const signing = env.MATRIX_SIGNING_KEY, session = env.MATRIX_SESSION;
   if (!/^[a-f0-9]{64}$/.test(signing || '') || !/^[a-f0-9-]{36}$/.test(session || '')) throw Error('Start the disposable backend with local.sh.');
   const challenge = crypto.randomBytes(24).toString('hex');
   const proof = await exchange(base, 'GET', '/__matrix__/identity', { 'X-Matrix-Challenge': challenge });
   if (proof.status !== 200 || proof.raw !== crypto.createHmac('sha256', signing).update(session + challenge).digest('hex')) {
      throw Error('The listener did not prove it owns this disposable session.');
   }
   const f = initialFixtures();
   async function call(route, spec, role, isolate = false) {
      let body;
      if (spec.raw !== undefined) body = spec.raw;
      else if (spec.binary) body = spec.binary === 'pdf' ? Buffer.from('%PDF-1.4\n%%EOF') : fs.readFileSync(path.join(root, binaryFiles[spec.binary]));
      else if (spec.body !== undefined) body = JSON.stringify(spec.body);
      const headers = { 'X-Matrix-Session': session, ...(isolate ? { 'X-Matrix-Isolate': '1' } : {}), 'Idempotency-Key': uuid(), ...(body == null ? {} : { 'Content-Type': 'application/json' }),
         ...spec.headers, ...(role ? { Authorization: 'Bearer ' + token(role, signing) } : {}) };
      return exchange(base, route.method === 'ALL' ? 'GET' : route.method, resourcePath(route, spec, true), headers, body);
   }

   for (const [role, [id, email, account, level]] of Object.entries(actors)) {
      const me = await call(byKey.get('GET /user/fetchSingleUser/:accountID/:userID'), { params: { userID: id, accountID: account } }, role);
      const user = me.data?.activeUserData?.activeUser;
      if (me.status !== 200 || user?.account_id !== account || user.user_id !== id || user.email !== email ||
          user.access_level.toLowerCase() !== level) throw Error('Disposable tenant or role verification failed.');
   }
   for (const role of ['admin','foreign']) {
      const res = await call(byKey.get('GET /billing-entities'), { params: {} }, role);
      const entity = res.data?.entities?.find(e => e.is_default && Number(e.account_id) === actors[role][2]);
      if (!entity || !Number.isInteger(entity.billing_entity_id)) throw Error('Missing default fixture entity.');
      if (role === 'admin') { f.entityID = entity.billing_entity_id; f.entityVersion = entity.version; }
      else f.foreignEntityID = entity.billing_entity_id;
   }

   async function check(r, label, s, expected, role = 'admin', oracle, isolateVariant = false) {
      const row = { route: keyOf(r), case: label, expected, actualStatus: null, bodyExcerpt: '', result: 'pass' };
      let res;
      try {
         const isolated = !['GET','HEAD','ALL'].includes(r.method) && (isolateVariant || expected !== '2xx');
         res = await call(r, s, role, isolated);
         row.actualStatus = res.status;
         if (res.fixtureError) {
            Object.assign(row, { result: 'fail', problems: ['fixture isolation or teardown failed'], bodyExcerpt: '' });
            report.cases.push(row);
            return null;
         }
         row.bodyExcerpt = excerpt(message(res)) || (res.binary ? '[binary]' : res.bytes ? '[body redacted]' : '[empty]');
         if (Number.isFinite(Number(res.data?.status))) row.applicationStatus = Number(res.data.status);
         const problems = diagnose(res, expected);
         if (!problems.length && oracle) {
            const why = oracle(res.data);
            if (why) problems.push(why);
         }
         if (problems.length) {
            Object.assign(row, { result: 'fail', problems });
         }
      } catch {
         Object.assign(row, { result: 'fail', problems: ['request, response limit, or fixture evaluation failed'], bodyExcerpt: '' });
      }
      report.cases.push(row);
      return row.result === 'pass' ? res : null;
   }
   function gap(r, label, why) {
      report.cases.push({ route: keyOf(r), case: label, expected: 'fixture available', actualStatus: null, bodyExcerpt: '', result: 'skipped', reason: why });
   }
   // Use the staff member's own URL so a self/other guard cannot mask the role gate.
   for (const r of inventory) {
      const plain = { params: f };
      if (r.auth.includes('requireAuth')) await check(r, 'no token', plain, 401, null);
      if (protectedByRole(r)) await check(r, 'User role', { params: { ...f, userID: 90011, queryUserID: 90011 } }, 403, 'user');
   }

   const ordered = [...inventory].sort((a,b) => priority(a) - priority(b));
   let prepared = false;
   for (const r of ordered) {
      if (!prepared && priority(r) > 1) {
         await moneyScenario(f, check, gap);
         await prepareWorkflows(f, check);
         prepared = true;
      }
      if (r.path.includes('/updateCustomer/') && f.createdCustomerID) {
         const res = await check(byKey.get('GET /customer/activeCustomers/customerByID/:accountID/:userID/:customerID'),
            'look up new contact ID', { params: { ...f, customerID: f.createdCustomerID } }, '2xx');
         f.customerInfoID = res?.data?.customerData?.customerData?.customer_info_id;
      }
      // Fingerprints are concurrency guards and must come from the current ledger.
      if ((r.path === '/payments/receipts' && r.method === 'POST') || (r.method === 'POST' &&
          (/^\/(credit-memos|credits)\//.test(r.path) || r.path.endsWith('/credit-memos')))) {
         const state = await check(byKey.get('GET /payments/open-obligations'), 'prepare ' + keyOf(r),
            { params: f, query: { customerId: r.path.includes('credit-memos') ? 91101 : 900101, entityId: f.entityID } }, '2xx');
         f.fingerprint = state?.data?.ledgerFingerprint;
      }
      if (r.method === 'POST' && r.path.startsWith('/payments/receipts/:receiptID')) {
         const detail = await check(byKey.get('GET /payments/receipts/:receiptID'), 'prepare ' + keyOf(r), { params: requestFor(r, f).params }, '2xx');
         f.receiptFingerprint = detail?.data?.ledgerFingerprint;
      }
      const spec = requestFor(r, f);
      const missing = missingFixtures(r, spec);
      for (const [label, variant, expected] of invalidCases(r, spec, f)) {
         const lacks = missingFixtures(r, variant);
         const independent = label === 'malformed JSON' || label === 'other fixture account in URL' ||
            label === 'missing workflow input';
         if (lacks.length && !independent) {
            gap(r, label, 'Missing fixture: ' + lacks.join(', '));
            continue;
         }
         await check(r, label, variant, expected, r.auth.length ? 'admin' : null,
            expected === '2xx' ? data => moneyCheck(r, variant, data) : undefined, true);
      }
      if (spec.skip || missing.length) gap(r, 'happy path', spec.skip || 'Missing fixture: ' + missing.join(', '));
      else {
         const label = spec.expected === 410 ? 'retired route' : spec.expected === 403 ? 'tenant-restricted route' : spec.label || 'happy path';
         const res = await check(r, label, spec, spec.expected || '2xx', r.auth.length ? 'admin' : null,
            data => moneyCheck(r, spec, data));
         if (res) {
            capture(r, res.data, f);
            if (/^\/(accountAudit|account-audit)\/run\//.test(r.path) && f.jobId) {
               const poll = byKey.get('GET ' + r.path.replace('/run/', '/job/:jobId/'));
               for (let attempt = 0; attempt < 30; attempt++) {
                  const job = await check(poll, 'await fixture audit', { params: f }, '2xx');
                  if (!job) break;
                  capture(poll, job.data, f);
                  if (job.data?.processing_status !== 'processing') break;
                  await new Promise(resolve => setTimeout(resolve, 250));
               }
            }
         }
      }
   }
}

// Each branch starts with fresh synthetic records. Transactions and artifact
// generation go through HTTP so setup failures are visible in the same report.
async function prepareWorkflows(f, check) {
   const use = (key, label, body, extra = {}) => check(byKey.get(key), 'fixture: ' + label,
      { params: f, body, ...extra }, '2xx');
   const work = async (client, jobId = client) => use('POST /transactions/createTransaction/:accountID/:userID',
      'unbilled charge ' + client, { entityId: f.entityID, transaction: transaction(today(), { customerID: client,
         customerJobID: jobId, selectedJobID: jobId, transactionType: 'Charge', minutes: null, quantity: 1, unitCost: 80, totalTransaction: 80 }) });
   async function issue(client) {
      const r = await use('POST /invoices/createInvoice/:accountID/:userID', 'issue ' + client, invoice(f, client, true));
      if (!r) return;
      const profile = await use('GET /customer/activeCustomers/customerByID/:accountID/:userID/:customerID',
         'issued invoice ID ' + client, undefined, { params: { ...f, customerID: client }, query: { section: 'invoices' } });
      const rows = profile?.data?.customerInvoiceData?.customerInvoices || [];
      return Math.max(0, ...rows.filter(row => !row.parent_invoice_id).map(row => Number(row.customer_invoice_id))) || undefined;
   }
   const state = client => use('GET /payments/open-obligations', 'open balances ' + client, undefined,
      { query: { customerId: client, entityId: f.entityID } });
   async function receipt(client, ref, amount, allocate) {
      const ledger = (await state(client))?.data;
      if (!ledger || (allocate && !ledger.obligations?.length)) return;
      return (await use('POST /payments/receipts', ref, { entityId: f.entityID, customerId: client, amount, date: today(),
         method: 'check', reference: ref, reason: 'Matrix receipt setup', ledgerFingerprint: ledger.ledgerFingerprint,
         allocations: allocate ? [{ obligationId: ledger.obligations[0].obligation_id, amount }] : [] }))?.data;
   }
   // A void, a credit memo, and the sent-payment exception each need an
   // untouched issued statement. The latter needs a subsequent carrying bill.
   for (const [client, key] of [[91101,'memoInvoiceID'], [91102,'voidInvoiceID'], [91103,'exceptionInvoiceID']]) {
      if (await work(client)) mark(f, key, await issue(client));
   }
   if (f.exceptionInvoiceID) {
      const payment = await use('POST /payments/createPayment/:accountID/:userID', 'check on a sent invoice',
         { entityId: f.entityID, payment: { customerID: 91103, unitCost: 10, transactionDate: today(), formOfPayment: 'Check',
            paymentReferenceNumber: 'Matrix-exception', selectedInvoiceID: f.exceptionInvoiceID } });
      mark(f, 'exceptionPaymentID', payment?.data?.changed?.payments?.[0]?.payment_id);
      if (payment) f.exceptionInvoiceID = await issue(91103);
   }
   // Moving a $10 application requires two open original obligations. Keep
   // this check unissued. A separate check is issued for the NSF lifecycle.
   if (await work(91104) && await issue(91104) && await work(91104) && await issue(91104)) {
      const r = await receipt(91104, 'Matrix-correction', 10, true);
      mark(f, 'correctionReceiptID', r?.receipt?.receipt_id);
      mark(f, 'correctionApplicationID', r?.applications?.[0]?.application_id);
      const balances = await state(91104);
      mark(f, 'correctionTargetID', balances?.data?.obligations?.[1]?.obligation_id);
   }
   if (f.fifoReceiptID && await work(900103, 9001003) && await issue(900103)) f.bouncedReceiptID = f.fifoReceiptID;
   if (await work(91107)) mark(f, 'paymentInvoiceID', await issue(91107));
   // Refund history locks the main retainer. Exercise ordinary deletion on an unused one.
   const retainerRoute = byKey.get('POST /retainers/createRetainer/:accountID/:userID');
   const unused = await use(keyOf(retainerRoute), 'unused retainer for deletion', requestFor(retainerRoute, f).body);
   mark(f, 'unusedRetainerID', unused?.data?.changed?.retainers?.[0]?.retainer_id);
   mark(f, 'cancelReceiptID', (await receipt(91107, 'Matrix-cancel', 7, false))?.receipt?.receipt_id);
   await work(91105);
   await work(91106);
   const movable = await work(91107, 91201);
   mark(f, 'reclassTransactionID', movable?.data?.changed?.transactions?.[0]?.transaction_id);
   const duplicate = await work(900101, 9001001);
   mark(f, 'secondTransactionID', duplicate?.data?.changed?.transactions?.[0]?.transaction_id);
}

async function moneyScenario(f, check, gap) {
   const work = byKey.get('POST /transactions/createTransaction/:accountID/:userID');
   const bill = byKey.get('POST /invoices/createInvoice/:accountID/:userID');
   const open = byKey.get('GET /payments/open-obligations');
   const receive = byKey.get('POST /payments/receipts');
   const client = 900103, jobId = 9001003;
   const scope = { entityId: f.entityID, customerId: client };
   const load = (name, oracle) => check(open, name, { params: f, query: scope }, '2xx', 'admin', oracle);
   // docs/scenarios/01-work.md and H2-receipts-and-aging.md. Constants below
   // are independent of the application's pricing and allocation functions.
   const entries = [
      [{ minutes: 7, quantity: 0.2, unitCost: 75, totalTransaction: 15 }, { minutes: null, transactionType: 'Charge', quantity: 2, unitCost: 142.50, totalTransaction: 285 }],
      [{ minutes: null, transactionType: 'Charge', quantity: 3, unitCost: 150, totalTransaction: 450 }],
      [{ minutes: null, transactionType: 'Charge', quantity: 4, unitCost: 100, totalTransaction: 400 }]
   ];
   for (const [i, batch] of entries.entries()) {
      for (const price of batch) {
         const body = { entityId: f.entityID, transaction: transaction(today(), { customerID: client, customerJobID: jobId, selectedJobID: jobId, ...price }) };
         const res = await check(work, price.minutes ? '7 minutes at the fixture employee rate of $75/hour = 0.2 hours and $15' :
            price.quantity + ' units at $' + price.unitCost + ' = $' + price.totalTransaction, { params: f, body }, '2xx', 'admin', data => {
            const row = data?.changed?.transactions?.[0];
            if (!row || Number(row.total_transaction) !== price.totalTransaction || Number(row.quantity) !== price.quantity ||
                Number(row.unit_cost) !== price.unitCost) return 'returned transaction amount, rate or quantity differs from hand calculation';
         });
         if (!res) { gap(receive, 'oldest-first allocation', 'Work fixture failed.'); return; }
      }
      const due = [300, 750, 1150][i];
      const res = await check(bill, 'issue statement with $' + due + ' due', { params: f, body: invoice(f, client, true) }, '2xx', 'admin', data => {
         if (Number(data?.invoicesWithDetail?.[0]?.invoiceTotal) !== due) return 'issued statement total differs from $' + due;
      });
      if (!res) { gap(receive, 'oldest-first allocation', 'Invoice fixture failed.'); return; }
      mark(f, 'invoiceFile', res.data?.fileLocation);
   }
   const before = await load('three original balances = $300, $450, $400', d =>
      !d || d.billedCents !== 115000 || JSON.stringify(d.obligations?.map(o => o.openCents)) !== '[30000,45000,40000]' ?
         'expected $1,150 and three open obligations in issue order' : null);
   if (!before) { gap(receive, 'oldest-first allocation', 'Open balances differ from the fixture.'); return; }
   const debts = before.data.obligations;
   mark(f, 'invoiceID', debts[0].original_invoice_id || debts[0].carrying_invoice_id);
   mark(f, 'obligationID', debts[2].obligation_id);
   const allocations = debts.map((o,i) => ({ obligationId: o.obligation_id, amount: [300,450,250][i] }));
   const res = await check(receive, '$1,000 applied oldest-first, $0 held', { params: f, body: {
      ...scope, amount: 1000, date: today(), method: 'check', reference: 'Matrix-FIFO', allocations, ledgerFingerprint: before.data.ledgerFingerprint
   } }, '2xx', 'admin', d => {
      if (Number(d?.applied) !== 1000 || d.remainingCredit == null || Number(d.remainingCredit) !== 0) return 'expected $1,000 applied and zero remaining credit';
      if (d.applications?.length !== allocations.length || !allocations.every((line, i) =>
         d.applications[i].obligation_id === line.obligationId && Number(d.applications[i].amount) === line.amount)) {
         return 'receipt applications differ from the expected oldest-first amounts of $300, $450 and $250';
      }
   });
   if (!res) return;
   capture(receive, res.data, f);
   f.fifoReceiptID = f.receiptID;
   await load('only newest obligation retains $150', d => !d || d.billedCents !== 15000 || d.obligations?.length !== 1 ||
      d.obligations[0].obligation_id !== debts[2].obligation_id || d.obligations[0].openCents !== 15000 ?
      'expected $150 outstanding on the newest original invoice only' : null);
}

function runId(env) { return crypto.createHash('sha256').update(env.MATRIX_SESSION || '').digest('hex').slice(0, 16); }
function save(report) {
   const failures = report.cases.filter(c => c.result === 'fail');
   const skipped = report.cases.filter(c => c.result === 'skipped');
   report.counts = { routes: inventory.length, exercisedRoutes: new Set(report.cases.filter(c => c.result !== 'skipped' && c.actualStatus !== null).map(c => c.route)).size,
      passed: report.cases.length - failures.length - skipped.length, failed: failures.length, skipped: skipped.length };
   const cell = s => String(s ?? '—').replace(/[|\r\n]/g, ' ');
   const md = ['# DS2 API matrix', '', `Run ${report.runId}. ${report.counts.exercisedRoutes}/${inventory.length} routes exercised. ${report.counts.passed} cases passed, ${failures.length} failed, ${skipped.length} skipped.`,
      '', report.cleanup, '', '| Result | Route | Case | Expected | HTTP | Application status | Finding | Redacted excerpt |',
      '|---|---|---|---|---|---|---|---|',
      ...[...failures, ...skipped, ...report.cases.filter(c => c.result === 'pass')].map(c => '| ' +
         [c.result, c.route, c.case, c.expected, c.actualStatus, c.applicationStatus, c.reason || c.problems?.join(', '), c.bodyExcerpt].map(cell).join(' | ') + ' |'), ''];
   fs.mkdirSync(reportDir, { recursive: true });
   for (const [ext, data] of [['json', JSON.stringify(report, null, 2) + '\n'], ['md', md.join('\n')]]) {
      const dest = path.join(reportDir, 'api-matrix-report.' + ext);
      const tmp = dest + '.' + report.runId + '.tmp';
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, dest);
   }
}
async function main() {
   if (process.argv[2] === '--record-cleanup') {
      const filename = path.join(reportDir, 'api-matrix-report.json');
      if (!fs.existsSync(filename)) return;
      const report = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (report.runId !== runId(process.env)) return;
      if (process.argv[3] === '0') {
         report.cleanup = 'Removed the disposable database and object store, including append-only records.';
      } else {
         const scratch = process.argv[4];
         if (!/^\/tmp\/ds2-api-matrix\.[a-zA-Z0-9]+$/.test(scratch)) throw Error('Invalid cleanup directory');
         const remaining = [];
         if (fs.existsSync(path.join(scratch, 'pg'))) remaining.push('database cluster with fixture rows, including any receipts, audit records and locked invoices');
         if (fs.existsSync(path.join(scratch, 'blobs'))) remaining.push('object store with fixture uploads and generated documents');
         report.cleanup = `Cleanup failed in ${scratch}. Inspect the ${remaining.join(' and the ') || 'scratch directory and fixture services'}.`;
      }
      save(report);
      return;
   }
   const report = { runId: runId(process.env), started: new Date().toISOString(),
      cleanup: 'Teardown unconfirmed. The disposable cluster may still contain receipts, audit records and locked invoices, and the object store may retain associated files.', cases: [] };
   try { await matrix(process.env, report); }
   catch (e) {
      // Only project-authored diagnostic strings can be persisted. Socket and
      // parser exceptions can include request data.
      const why = /^(?:Only synthetic|API_BASE must|Start the disposable|The listener did not|Disposable tenant|Missing default fixture)/.test(e.message) ?
         e.message : 'Transport or fixture setup failed before completion.';
      report.incomplete = true;
      report.cases.push({ route: 'matrix setup', case: 'run to completion', expected: 'verified local fixtures',
         actualStatus: null, result: 'fail', problems: [why], bodyExcerpt: '' });
   } finally {
      report.finished = new Date().toISOString();
      save(report);
      process.exitCode = report.incomplete ? 2 : report.counts.failed ? 1 : report.counts.skipped ? 2 : 0;
   }
}
module.exports = { runId, target, resourcePath, diagnose, hasDiagnosticLeak, excerpt, invalidCases, missingFixtures, moneyScenario, moneyCheck, capture };
if (require.main === module) main().catch(() => { console.error('Could not write the API matrix report.'); process.exitCode = 1; });
