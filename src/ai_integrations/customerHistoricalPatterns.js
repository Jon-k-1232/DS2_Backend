// Per-customer historical signal pulled from customer_transactions to give
// the AI guardrails and to feed a deterministic post-AI job assignment.
//
// Why this exists: notes alone are not always enough to pick the right
// general_work_description / customer_job. But each customer has a long
// history of (work_desc, job) pairings that captures how their work is
// actually billed. For high-volume customers (JKA, KFP) this signal is
// dramatically stronger than the AI's best guess.
//
// IMPORTANT: detailed_work_description is the real notes column on
// customer_transactions. The `note` column is empty legacy.

const { parentJobs, allowedJob } = require('../endpoints/job/tracker-job-patterns');
const { detectAndRedact } = require('../utils/comprehend');

const FEW_SHOT_LIMIT = Number(process.env.CUSTOMER_FEWSHOT_LIMIT || 8);
const HISTORICAL_LOOKBACK_DAYS = Number(process.env.CUSTOMER_HISTORY_LOOKBACK_DAYS || 365);
const MIN_DETERMINISTIC_COUNT = Number(process.env.MIN_DETERMINISTIC_JOB_COUNT || 5);

const _isRealText = s => typeof s === 'string' && s.trim().length > 0 && s.trim().toLowerCase() !== 'undefined';

const _loadParentJobs = (db, accountId, customerId) => parentJobs(db, accountId, customerId).where('j.is_job_complete', false);

const _loadWorkDescJobCounts = (db, accountId, customerId) =>
   db('customer_transactions')
      .where({ account_id: accountId, customer_id: customerId })
      .whereNotNull('general_work_description_id')
      .whereNotNull('customer_job_id')
      .groupBy('general_work_description_id', 'customer_job_id')
      .select('general_work_description_id', 'customer_job_id')
      .count({ n: '*' });

// A more frequent job in another business must not displace an eligible job.
const _topJobs = (rows, jobs) => {
   const eligible = new Set(jobs.map(job => job.customer_job_id));
   const top = new Map();
   for (const r of rows) {
      if (!eligible.has(r.customer_job_id)) continue;
      const wdId = r.general_work_description_id;
      const n = Number(r.n);
      const cur = top.get(wdId);
      if (!cur || n > cur.count) {
         top.set(wdId, { customer_job_id: r.customer_job_id, count: n });
      }
   }
   return top;
};

// For each (work_desc_id), historical billable counts. Used to decide
// is_transaction_billable on auto-insert when the regex-based admin pattern
// doesn't match. e.g. retainer clients where every Tax Return Preparation
// row is historically non-billable (covered by retainer flat-fee).
const _loadWorkDescToBillableMap = async (db, accountId, customerId) => {
   const rows = await db('customer_transactions')
      .where({ account_id: accountId, customer_id: customerId })
      .whereNotNull('general_work_description_id')
      .groupBy('general_work_description_id', 'is_transaction_billable')
      .select('general_work_description_id', 'is_transaction_billable')
      .count({ n: '*' });

   const map = new Map();
   for (const r of rows) {
      const wdId = r.general_work_description_id;
      const cur = map.get(wdId) || { billable: 0, nonBillable: 0 };
      if (r.is_transaction_billable === false) cur.nonBillable += Number(r.n);
      else cur.billable += Number(r.n);
      map.set(wdId, cur);
   }
   return map;
};

// Pull the most recent N (detailed_work_description, work_desc) examples for
// this customer. These get injected as customer-scoped few-shots in the AI
// prompt to bias the AI toward this customer's actual patterns.
//
// detailed_work_description is the RAW human note (names, emails, phone
// numbers, SSNs, street addresses...). It gets exactly the redaction the
// current row's notes get in redactRowForAi — Comprehend PII detection plus the
// known-name / email / phone / SSN / card fallback — BEFORE it can reach a
// model prompt. Redaction runs before truncation so a name cut at the 200-char
// boundary can't survive.
const _loadCustomerFewShots = async (db, accountId, customerId, gwdMap, knownNames = [], ordinaryWords) => {
   const cutoff = new Date();
   cutoff.setUTCDate(cutoff.getUTCDate() - HISTORICAL_LOOKBACK_DAYS);
   const rows = await db('customer_transactions as t')
      .leftJoin('customer_general_work_descriptions as g', 'g.general_work_description_id', 't.general_work_description_id')
      .where('t.account_id', accountId)
      .where('t.customer_id', customerId)
      .whereNotNull('t.general_work_description_id')
      .where('t.transaction_date', '>=', cutoff.toISOString().slice(0, 10))
      .whereNotNull('t.detailed_work_description')
      .where('t.detailed_work_description', '<>', '')
      .where('t.detailed_work_description', '<>', 'undefined')
      .select('t.detailed_work_description', 'g.general_work_description as work_desc_label', 't.general_work_description_id', 't.transaction_date')
      .orderBy('t.transaction_date', 'desc')
      .limit(FEW_SHOT_LIMIT * 4); // overfetch so we can dedupe

   // Dedupe by (work_desc_id) so the AI sees variety, not 8 copies of "Administrative"
   const seen = new Set();
   const picked = [];
   for (const r of rows) {
      if (!_isRealText(r.detailed_work_description)) continue;
      const key = r.general_work_description_id;
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(r);
      if (picked.length >= FEW_SHOT_LIMIT) break;
   }
   return Promise.all(
      picked.map(async r => {
         const { redacted } = await detectAndRedact(r.detailed_work_description, { accountId, knownNames, ordinaryWords });
         return { dwd: String(redacted || '').slice(0, 200), work_desc_label: r.work_desc_label };
      })
   );
};

const _loadCustomerHistory = async (db, accountId, customerId, gwdMap, knownNames, ordinaryWords) => {
   const [jobs, counts, workDescToBillableMap, fewShots] = await Promise.all([
      _loadParentJobs(db, accountId, customerId),
      _loadWorkDescJobCounts(db, accountId, customerId),
      _loadWorkDescToBillableMap(db, accountId, customerId),
      _loadCustomerFewShots(db, accountId, customerId, gwdMap, knownNames, ordinaryWords)
   ]);
   return { jobs, counts, workDescToBillableMap, fewShots };
};

const loadCustomerHistoricalPatterns = async (db, accountId, customerId, { entityId, cache, gwdMap = null, knownNames = [], ordinaryWords } = {}) => {
   if (!customerId) return null;
   // The batch cache belongs to one account. Share reads and few-shot redaction
   // across its rows, then rank jobs for each row's resolved business.
   let pending = cache?.get(customerId);
   if (!pending) {
      pending = _loadCustomerHistory(db, accountId, customerId, gwdMap, knownNames, ordinaryWords).catch(err => {
         cache?.delete(customerId);
         throw err;
      });
      cache?.set(customerId, pending);
   }
   const { jobs, counts, workDescToBillableMap, fewShots } = await pending;
   const parentJobs = jobs.filter(job => allowedJob(job, entityId));
   return { parentJobs, workDescToJobMap: _topJobs(counts, parentJobs), workDescToBillableMap, fewShots };
};

// Pick the customer_job_id for a given (customer, work_desc) using historical
// pairings. Returns { customer_job_id, count, source } or null. Caller decides
// whether to fall back to other heuristics if this returns null.
const pickJobFromHistory = (patterns, workDescId, { minCount = MIN_DETERMINISTIC_COUNT } = {}) => {
   if (!patterns || !workDescId) return null;
   const hit = patterns.workDescToJobMap.get(Number(workDescId));
   if (!hit) return null;
   if (hit.count < minCount) return { ...hit, source: 'history_low_confidence' };
   const stillValid = patterns.parentJobs.some(pj => pj.customer_job_id === hit.customer_job_id);
   if (!stillValid) return null;
   return { ...hit, source: 'history' };
};

// Decide is_transaction_billable from historical (customer, work_desc) pattern.
// Returns:
//   true  — historically billable (>= BILLABLE_RATE_HIGH and >= MIN_SAMPLE)
//   false — historically non-billable (>= NONBILLABLE_RATE_HIGH and >= MIN_SAMPLE)
//   null  — insufficient signal; caller should fall back to other heuristics
const NONBILLABLE_RATE_THRESHOLD = 0.7;
const BILLABLE_RATE_THRESHOLD = 0.7; // applies to billable rate (= 1 - nonBillableRate)
const MIN_BILLABLE_SAMPLE = 5;

const pickBillableFromHistory = (patterns, workDescId, { minSample = MIN_BILLABLE_SAMPLE } = {}) => {
   if (!patterns || !patterns.workDescToBillableMap || !workDescId) return null;
   const hit = patterns.workDescToBillableMap.get(Number(workDescId));
   if (!hit) return null;
   const total = hit.billable + hit.nonBillable;
   if (total < minSample) return null;
   const nbRate = hit.nonBillable / total;
   if (nbRate >= NONBILLABLE_RATE_THRESHOLD) return false;
   if (nbRate <= 1 - BILLABLE_RATE_THRESHOLD) return true;
   return null; // mixed
};

// Aggregate by job TYPE across job versions, including closed jobs.
async function judgeHistory(db, accountId, customerId, workId, beforeId = null) {
   const history = () => {
      const q = db('customer_transactions as t').where({ 't.account_id': accountId, 't.customer_id': customerId });
      return beforeId == null ? q : q.where('t.transaction_id', '<', beforeId);
   };
   const rate = () => db.raw('avg(t.is_transaction_billable::int)::float as billable_rate');
   const [top, work] = await Promise.all([
      history().join('customer_jobs as j', 'j.customer_job_id', 't.customer_job_id')
         .join('customer_job_types as jt', 'jt.job_type_id', 'j.job_type_id')
         .join('customer_general_work_descriptions as w', 'w.general_work_description_id', 't.general_work_description_id')
         .groupBy('w.general_work_description_id', 'jt.job_type_id', 'w.general_work_description', 'jt.job_description')
         .select('w.general_work_description as work_type', 'jt.job_description as job_type', rate())
         .count({ count: '*' }).orderBy('count', 'desc').orderBy('w.general_work_description_id').orderBy('jt.job_type_id').limit(5),
      history().where('t.general_work_description_id', workId).first(rate())
   ]);
   return { history: top, billable_rate: work?.billable_rate ?? null };
}

module.exports = {
   judgeHistory,
   loadCustomerHistoricalPatterns,
   loadWorkDescToBillableMap: _loadWorkDescToBillableMap,
   pickJobFromHistory,
   pickBillableFromHistory,
   FEW_SHOT_LIMIT,
   HISTORICAL_LOOKBACK_DAYS,
   MIN_DETERMINISTIC_COUNT,
   MIN_BILLABLE_SAMPLE
};
