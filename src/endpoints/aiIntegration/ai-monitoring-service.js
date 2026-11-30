'use strict';

const queries = require('./ai-monitoring-queries');
const DAY = 86400000;
const isoDay = date => date.toISOString().slice(0, 10);
const shiftDay = (date, days) => isoDay(new Date(Date.parse(date) + days * DAY));

function invalid(message) {
   throw Object.assign(new Error(message), { status: 400 });
}

function date(value) {
   if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) ||
      value.startsWith('0000') || !Number.isFinite(Date.parse(value)) || isoDay(new Date(value)) !== value) {
      invalid('Use a valid YYYY-MM-DD date.');
   }
   return value;
}

function integer(value) {
   if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      invalid('Use a positive integer.');
   }
   return Number(value);
}

function parameters(query, accountId, drill = false, now = new Date()) {
   if (query.day !== undefined && (!drill || query.from !== undefined || query.to !== undefined)) {
      invalid('Choose a day or a date range.');
   }
   const to = date(query.day ?? query.to ?? isoDay(now));
   const from = date(query.day ?? query.from ?? shiftDay(to, -29));
   if (from > to || Date.parse(to) - Date.parse(from) >= 92 * DAY) invalid('Choose 1 through 92 inclusive days.');
   const p = { accountId, from, to };
   if (query.entityId !== undefined) {
      p.entityId = query.entityId === 'unassigned' ? 'unassigned' : integer(query.entityId);
      if (p.entityId > 2147483647) invalid('Invalid entityId.');
   }
   if (drill) {
      if (!queries.metrics.includes(query.metric)) invalid('Unknown drill-down metric.');
      p.metric = query.metric;
      p.limit = Math.min(integer(query.limit ?? '200'), 200);
      for (const key of ['model', 'feature', 'reason', 'mode']) {
         if (query[key] === undefined) continue;
         if (typeof query[key] !== 'string' || !query[key].length || query[key].length > 120) invalid('Invalid filter.');
         p[key] = query[key];
      }
   }
   return p;
}

const rate = (n, d) => d ? n / d : null;
const verdicts = () => ({ agree: 0, disagree: 0, unsure: 0, unavailable: 0 });
const emptyUsage = () => ({ calls: 0, errors: 0, fallbacks: 0, inputTokens: 0, outputTokens: 0,
   costUsd: 0, knownCostUsd: 0, unknownPrices: 0, p50LatencyMs: null, p95LatencyMs: null });

function bucket() {
   return { processed: 0, autoPosted: 0, held: 0, heldByReason: {}, correctedRows: 0, correctionsByField: {},
      judge: { shadow: verdicts(), enforce: verdicts(), unknown: verdicts() },
      bedrock: { ...emptyUsage(), byModelFeature: [] },
      providerCalls: { bedrock: 0, local: 0 }, local: { calls: 0, succeeded: 0, failed: 0 }, piiBlocked: 0 };
}

function addFact(target, f) {
   if (f.metric) {
      const n = Number(f.n);
      switch (f.metric) {
         case 'held': target.held += n; target.heldByReason[f.reason] = n; break;
         case 'corrections': target.correctionsByField[f.reason] = n; break;
         case 'judge': target.judge[f.mode][f.reason] = n; break;
         default: target[f.metric] = n;
      }
      return;
   }
   if (f.kind === 'providers') {
      const calls = Number(f.local_calls), succeeded = Number(f.local_succeeded);
      target.providerCalls = { bedrock: Number(f.bedrock_calls), local: calls };
      target.local = { calls, succeeded, failed: calls - succeeded };
      target.piiBlocked = Number(f.pii_blocked);
      return;
   }
   const usage = { calls: Number(f.calls), errors: Number(f.errors), fallbacks: Number(f.fallbacks),
      inputTokens: Number(f.input_tokens), outputTokens: Number(f.output_tokens),
      unknownPrices: Number(f.unknown_prices),
      knownCostUsd: Number(f.calls) > 0 && f.known_cost == null ? null : Number(f.known_cost),
      costUsd: Number(f.unknown_prices) ? 'unknown' : Number(f.known_cost),
      p50LatencyMs: f.p50, p95LatencyMs: f.p95 };
   if (f.all_models) Object.assign(target.bedrock, usage);
   else target.bedrock.byModelFeature.push({ model: f.model_id, feature: f.feature, ...usage });
}

function finish(target) {
   const counts = Object.values(target.judge);
   target.autoPostRate = rate(target.autoPosted, target.processed);
   target.correctionRate = rate(target.correctedRows, target.autoPosted);
   target.judgeDisagreementRate = rate(counts.reduce((n, v) => n + v.disagree, 0),
      counts.reduce((n, v) => n + v.agree + v.disagree + v.unsure, 0));
   target.bedrock.byModelFeature.sort((a, b) => a.model.localeCompare(b.model) || a.feature.localeCompare(b.feature));
   return target;
}

async function summary(db, p) {
   const { rows } = await db.raw(queries.summaryQuery(p), p);
   const period = () => ({ all: bucket(), businesses: new Map() });
   const totals = period(), days = new Map();
   for (let t = Date.parse(p.from); t <= Date.parse(p.to); t += DAY) days.set(isoDay(new Date(t)), period());
   for (const { fact } of rows) {
      const group = fact.day ? days.get(fact.day) : totals;
      if (fact.all_entities) addFact(group.all, fact);
      else {
         if (!group.businesses.has(fact.entity_id)) group.businesses.set(fact.entity_id, bucket());
         addFact(group.businesses.get(fact.entity_id), fact);
      }
   }
   const render = group => ({ ...finish(group.all), businesses: [...group.businesses]
      .sort(([a], [b]) => (a ?? Infinity) - (b ?? Infinity))
      .map(([entityId, data]) => ({ entityId, ...finish(data) })) });
   return { from: p.from, to: p.to, totals: render(totals),
      daily: [...days].map(([day, group]) => ({ day, ...render(group) })) };
}

async function drillDown(db, p) {
   const { rows } = await db.raw(queries.rowsQuery(p), p);
   return rows.map(({ id, reason }) => ({ id, reason }));
}

module.exports = { parameters, summary, drillDown, isoDay, shiftDay };
