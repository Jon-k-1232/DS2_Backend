'use strict';
// Read-only report for cleaning up the work-type list (Trello #53).
// For one account: each work type's usage, near-duplicate names, and pairs
// people use interchangeably (the same note text filed under different types,
// and note vocabulary that overlaps). Output holds work-type names and counts
// only: no notes, no client or employee names.
//
//   DS2_ENV_FILE=.env.local DATABASE_NAME=ds2_prod_1128 \
//     node scripts/billing-rules/work-type-report.js --account 1 --out /tmp/work-types.md
const fs = require('fs');
const { parseArgs } = require('util');
const { makeDb } = require('../_db');
const { id } = require('../../src/utils/ledgerAction');
const { loadInternalCustomerIds } = require('../../src/endpoints/timesheets/internal-customers');

const STOP = new Set(('a an and as at by for from in of on or the to with was were is are be been this that these those it its ' +
   'per re via into onto over under about after before during new old all any each other same than then there their them ' +
   'up out off no not yes we our you your he she his her they client clients call called email emailed').split(' '));
const norm = s => String(s || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tokens = s => norm(s).split(' ').filter(t => t.length > 2 && !/\d/.test(t) && !STOP.has(t));
const labelKey = s => norm(s).split(' ').map(t => t.replace(/s$/, '')).sort().join(' ');

function levenshtein(a, b) {
   const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
   for (let j = 1; j <= b.length; j++) d[0][j] = j;
   for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
   }
   return d[a.length][b.length];
}
const jaccard = (a, b) => { const A = new Set(a), B = new Set(b); const i = [...A].filter(x => B.has(x)).length; return i / (A.size + B.size - i || 1); };

async function report(db, accountId, since) {
   // The firm's own clients carry internal time saved as billable; leave them out of the billable share.
   const internal = [...await loadInternalCustomerIds(db, accountId)].map(Number);
   const types = (await db.raw(`
      SELECT w.general_work_description_id AS id, w.general_work_description AS label, w.is_general_work_description_active AS active,
         count(t.transaction_id) AS uses, count(t.transaction_id) FILTER (WHERE t.transaction_date >= ?) AS recent,
         count(t.transaction_id) FILTER (WHERE NOT (t.customer_id = ANY(?::int[]))) AS client_uses,
         count(t.transaction_id) FILTER (WHERE t.is_transaction_billable AND NOT (t.customer_id = ANY(?::int[]))) AS billable,
         max(t.transaction_date)::date::text AS last_used
      FROM customer_general_work_descriptions w
      LEFT JOIN customer_transactions t ON t.account_id = w.account_id AND t.general_work_description_id = w.general_work_description_id
      WHERE w.account_id = ? GROUP BY 1, 2, 3 ORDER BY 2, 1`, [since, internal, internal, accountId])).rows
      .map(r => ({ ...r, uses: +r.uses, recent: +r.recent, clientUses: +r.client_uses, billable: +r.billable }));
   const byId = new Map(types.map(t => [t.id, t]));

   // Near-duplicate names.
   const names = [];
   for (let i = 0; i < types.length; i++) for (let j = i + 1; j < types.length; j++) {
      const a = types[i], b = types[j];
      const ka = labelKey(a.label), kb = labelKey(b.label);
      const close = ka === kb || jaccard(ka.split(' '), kb.split(' ')) >= 0.6 ||
         (ka.length > 5 && levenshtein(norm(a.label), norm(b.label)) <= 2);
      if (close) names.push({ a, b, same: ka === kb });
   }

   // Note text and vocabulary per type, recent work only.
   const notes = (await db.raw(`
      SELECT general_work_description_id AS id, coalesce(nullif(detailed_work_description, ''), note) AS text
      FROM customer_transactions WHERE account_id = ? AND transaction_date >= ? AND general_work_description_id IS NOT NULL`, [accountId, since])).rows;
   const sameText = new Map(); // normalized note -> Set(type ids)
   const vocab = new Map(); // type id -> Map(token -> count)
   for (const { id: typeId, text } of notes) {
      const n = norm(text);
      if (n.length >= 12) { if (!sameText.has(n)) sameText.set(n, new Set()); sameText.get(n).add(typeId); }
      const v = vocab.get(typeId) || new Map(); vocab.set(typeId, v);
      for (const tok of new Set(tokens(text))) v.set(tok, (v.get(tok) || 0) + 1);
   }
   const shared = new Map(); // "a|b" -> count of distinct note texts used under both
   for (const ids of sameText.values()) {
      const list = [...ids].sort((x, y) => x - y);
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
         const k = list[i] + '|' + list[j]; shared.set(k, (shared.get(k) || 0) + 1);
      }
   }
   // Vocabulary overlap: cosine of tf-idf over types with enough recent lines.
   const docs = [...vocab.entries()].filter(([t]) => (byId.get(t)?.recent || 0) >= 20);
   const df = new Map();
   for (const [, v] of docs) for (const tok of v.keys()) df.set(tok, (df.get(tok) || 0) + 1);
   const vec = new Map(docs.map(([t, v]) => {
      const total = [...v.values()].reduce((s, c) => s + c, 0);
      const w = new Map([...v].map(([tok, c]) => [tok, (c / total) * Math.log(1 + docs.length / df.get(tok))]));
      const len = Math.sqrt([...w.values()].reduce((s, x) => s + x * x, 0)) || 1;
      return [t, new Map([...w].map(([k, x]) => [k, x / len]))];
   }));
   const pairs = [];
   const ids = [...vec.keys()];
   for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const [a, b] = [ids[i], ids[j]].sort((x, y) => x - y);
      const va = vec.get(a), vb = vec.get(b);
      let cos = 0; for (const [k, x] of va) if (vb.has(k)) cos += x * vb.get(k);
      const same = shared.get(a + '|' + b) || 0;
      if (cos >= 0.5 || same >= 5) pairs.push({ a: byId.get(a), b: byId.get(b), cos, same });
   }
   for (const [k, same] of shared) {
      const [a, b] = k.split('|').map(Number);
      if (same >= 5 && !pairs.some(p => p.a.id === a && p.b.id === b)) pairs.push({ a: byId.get(a), b: byId.get(b), cos: null, same });
   }
   pairs.sort((x, y) => (y.same - x.same) || ((y.cos || 0) - (x.cos || 0)));
   return { types, names, pairs, internalCount: internal.length };
}

function markdown({ types, names, pairs, internalCount = 0 }, since) {
   const pct = (n, d) => d ? Math.round(100 * n / d) + '%' : '—';
   const row = t => `${t.label} (#${t.id}${t.active === false ? ', inactive' : ''})`;
   const lines = [`# Work-type cleanup report`, '',
      `Read-only. "Recent" means work dated on or after ${since}. Names and counts only. "Billable share" leaves out the firm's own ${internalCount} internal client(s). "Last used" can be in the future where a line has a mistyped date.`, '',
      `## Pairs people use interchangeably (${pairs.length})`, '',
      'Each pair is a candidate to merge, or to separate with a clear definition. "Same note text" counts distinct note texts filed under both types. "Vocabulary overlap" is the cosine similarity of the words used in notes (1.0 means identical).', '',
      '| Work type A | Recent | Work type B | Recent | Same note text | Vocabulary overlap |', '|---|---|---|---|---|---|',
      ...pairs.slice(0, 60).map(p => `| ${row(p.a)} | ${p.a.recent} | ${row(p.b)} | ${p.b.recent} | ${p.same} | ${p.cos == null ? '—' : p.cos.toFixed(2)} |`), '',
      `## Near-duplicate names (${names.length})`, '',
      '| Work type A | Uses | Work type B | Uses | Same words |', '|---|---|---|---|---|',
      ...names.map(n => `| ${row(n.a)} | ${n.a.uses} | ${row(n.b)} | ${n.b.uses} | ${n.same ? 'yes' : ''} |`), '',
      `## All work types (${types.length})`, '',
      '| Work type | Active | Uses (all time) | Recent | Billable share | Last used |', '|---|---|---|---|---|---|',
      ...[...types].sort((a, b) => b.recent - a.recent || b.uses - a.uses).map(t =>
         `| ${t.label} (#${t.id}) | ${t.active === false ? 'no' : 'yes'} | ${t.uses} | ${t.recent} | ${pct(t.billable, t.clientUses)} | ${t.last_used || 'never'} |`), ''];
   return lines.join('\n');
}

async function main() {
   const { values } = parseArgs({ options: { account: { type: 'string', default: '1' }, since: { type: 'string', default: '2025-01-01' }, out: { type: 'string' } } });
   const { DS2_ENV_FILE, DATABASE_NAME } = process.env;
   if (!DS2_ENV_FILE?.trim() || !DATABASE_NAME?.trim() || !values.out) throw new Error('Specify DS2_ENV_FILE, DATABASE_NAME and --out PATH.');
   if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since)) throw new Error('--since must be YYYY-MM-DD.');
   const db = makeDb({ envFile: DS2_ENV_FILE, database: DATABASE_NAME });
   try {
      const result = await db.transaction(async trx => {
         await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         return report(trx, id(values.account), values.since);
      });
      fs.writeFileSync(values.out, markdown(result, values.since));
      console.log(`Wrote ${values.out}: ${result.types.length} work types, ${result.pairs.length} confused pairs, ${result.names.length} near-duplicate names.`);
   } finally {
      await db.destroy();
   }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { report, markdown, labelKey };
