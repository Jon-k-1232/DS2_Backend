'use strict';

const express = require('express');
const { IncomingMessage, ServerResponse } = require('http');
const knex = require('knex')({ client: 'pg' }); // compile bindings only
const router = require('../../../src/endpoints/aiIntegration/ai-monitoring-router');
const service = require('../../../src/endpoints/aiIntegration/ai-monitoring-service');
const queries = require('../../../src/endpoints/aiIntegration/ai-monitoring-queries');
const auth = require('../../../src/endpoints/auth/auth-service');
const { requireAuth } = require('../../../src/endpoints/auth/jwt-auth');

const first = '2026-11-01', second = '2026-11-02';
const accountId = 7;

// The DB stub returns PostgreSQL grouping-set rows. The raw latency fixture is
// day one [0,10,20], day two [100]. Two field edits belong to the SAME entry.
function fixture() {
   const groups = [];
   function counts(day, all_entities, entity_id, values) {
      for (const [metric, n, reason, mode] of values) {
         groups.push({ day, all_entities, entity_id, metric, n, reason, mode });
      }
   }
   const dayOne = [['processed', 4], ['autoPosted', 3], ['held', 1, 'low_ai_confidence'],
      ['correctedRows', 1], ['corrections', 1, 'customer_id'], ['corrections', 1, 'customer_job_id'],
      ['judge', 1, 'disagree', 'shadow'], ['judge', 2, 'agree', 'enforce']];
   const dayTwo = [['processed', 2], ['autoPosted', 1], ['held', 1, 'judge_unavailable'],
      ['judge', 1, 'unavailable', 'enforce'], ['judge', 1, 'unsure', 'unknown']];
   for (const [day, entity, values] of [[first, 10, dayOne], [second, 20, dayTwo]]) {
      counts(day, 1, null, values);
      counts(day, 0, entity, values);
      counts(null, 0, entity, values);
   }
   counts(null, 1, null, [...dayOne.filter(([m]) => !['processed','autoPosted'].includes(m)),
      ...dayTwo.filter(([m]) => !['processed','autoPosted'].includes(m)), ['processed',6], ['autoPosted',4]]);
   const usage = (day, p50, p95, calls, unknown, known) => ({
      day, all_entities: 1, entity_id: null, all_models: 1,
      p50, p95, calls, unknown_prices: unknown, known_cost: known, input_tokens: 20, output_tokens: 10,
      errors: 1, fallbacks: 1
   });
   groups.push(usage(first, 10, 19, 3, 0, 0.003), usage(second, 100, 100, 1, 1, null),
      usage(null, 15, 88, 4, 1, 0.003),
      { ...usage(null, 100, 100, 1, 1, null), all_models: 0, model_id: 'backup', feature: 'tracker_judge' },
      { ...usage(null, 100, 100, 1, 1, null), all_entities: 0, entity_id: null });
   return { raw: async (sql, params) => {
      expect(knex.raw(sql, params).toSQL().toNative().bindings).to.include(accountId);
      expect(sql).to.include('SELECT DISTINCT day, entity_id, id');
      expect(sql).to.include('c.created_at >= t.attempted');
      expect(sql).to.include('tx.source_timesheet_entry_id');
      expect(sql).to.include("l.status IN ('error','malformed','truncated') AS error");
      expect(sql).to.include('count(*) FILTER (WHERE cost_usd IS NULL) AS unknown_prices, sum(cost_usd) AS known_cost');
      expect(sql).to.include("GROUPING SETS ((day, entity_id), (day), (entity_id), ())");
      for (const q of ['0.5','0.95']) expect(sql).to.include('percentile_cont(' + q + ') WITHIN GROUP (ORDER BY latency_ms)');
      return { rows: groups.map(fact => ({ fact })) };
   } };
}

describe('AI monitoring summary and evidence', () => {
   it('uses distinct corrected entries and whole-period percentiles and rates', async () => {
      const { totals, daily } = await service.summary(fixture(), { accountId, from: first, to: second });
      expect(totals).to.include({ processed: 6, autoPosted: 4, held: 2, correctedRows: 1,
         autoPostRate: 4/6, correctionRate: 1/4, judgeDisagreementRate: 1/4 });
      expect(totals.correctionsByField).to.deep.equal({ customer_id: 1, customer_job_id: 1 });
      expect(totals.heldByReason).to.deep.equal({ low_ai_confidence: 1, judge_unavailable: 1 });
      expect(totals.judge.enforce).to.deep.equal({ agree: 2, disagree: 0, unsure: 0, unavailable: 1 });
      expect(totals.bedrock).to.include({ p50LatencyMs: 15, p95LatencyMs: 88, costUsd: 'unknown',
         knownCostUsd: 0.003, unknownPrices: 1, calls: 4, errors: 1, fallbacks: 1 });
      expect(totals.bedrock.byModelFeature[0]).to.include({ model: 'backup', feature: 'tracker_judge', costUsd: 'unknown' });
      expect(daily.map(d => d.bedrock.p95LatencyMs)).to.deep.equal([19,100]);
      expect(daily[0].bedrock.costUsd).to.equal(0.003);
      expect(daily[1].bedrock).to.include({ costUsd: 'unknown', knownCostUsd: null, unknownPrices: 1 });
      expect(daily[0].businesses[0]).to.include({ entityId: 10, autoPosted: 3 });
      expect(totals.businesses.find(b => b.entityId === null).bedrock.calls).to.equal(1);
   });

   it('preserves empty days, no-sample percentiles and undefined rates', async () => {
      const { daily, totals } = await service.summary({ raw: async () => ({ rows: [] }) }, { accountId, from: first, to: second });
      expect(daily.map(d => d.day)).to.deep.equal([first, second]);
      expect(totals).to.include({ autoPostRate: null, correctionRate: null, judgeDisagreementRate: null });
      expect(totals.bedrock).to.include({ costUsd: 0, calls: 0, p95LatencyMs: null });
   });

   it('reports calls per provider, on-prem outcomes and name-guard blocks for the same buckets', async () => {
      const providers = (day, all_entities, entity_id, bedrock_calls, local_calls, local_succeeded, pii_blocked) =>
         ({ fact: { kind: 'providers', day, all_entities, entity_id, bedrock_calls, local_calls, local_succeeded, pii_blocked } });
      const db = { raw: async () => ({ rows: [
         providers(null, 1, null, 5, 3, 2, 1), providers(first, 1, null, 5, 3, 2, 1), providers(null, 0, 10, 4, 3, 2, 0)
      ] }) };
      const { totals, daily } = await service.summary(db, { accountId, from: first, to: second });
      for (const period of [totals, daily[0]]) {
         expect(period.providerCalls).to.deep.equal({ bedrock: 5, local: 3 });
         expect(period.local).to.deep.equal({ calls: 3, succeeded: 2, failed: 1 });
         expect(period.piiBlocked).to.equal(1);
      }
      expect(totals.businesses[0]).to.include({ entityId: 10, piiBlocked: 0 });
      expect(totals.businesses[0].providerCalls).to.deep.equal({ bedrock: 4, local: 3 });
      expect(daily[1]).to.include({ piiBlocked: 0 });
      expect(daily[1].providerCalls).to.deep.equal({ bedrock: 0, local: 0 });
      expect(daily[1].local).to.deep.equal({ calls: 0, succeeded: 0, failed: 0 });
      // The existing Bedrock block is still there.
      expect(totals.bedrock).to.include({ calls: 0, costUsd: 0 });
   });

   it('counts both providers while Bedrock usage and drill-downs stay Bedrock only', () => {
      const params = { accountId, from: first, to: second };
      const { sql, bindings } = knex.raw(queries.summaryQuery(params), params).toSQL().toNative();
      expect(bindings).to.include.members([accountId, first, second]);
      expect(sql).to.include("l.provider IN ('bedrock','local')");
      expect(sql).to.include("count(*) FILTER (WHERE provider = 'bedrock') AS bedrock_calls");
      expect(sql).to.include("count(*) FILTER (WHERE provider = 'local') AS local_calls");
      expect(sql).to.include("count(*) FILTER (WHERE provider = 'local' AND status = 'ok') AS local_succeeded");
      expect(sql).to.include("count(*) FILTER (WHERE status = 'pii_blocked') AS pii_blocked");
      expect(sql).to.include('FROM all_calls GROUP BY GROUPING SETS');
      for (const query of [sql, queries.rowsQuery({ metric: 'calls' })]) {
         expect(query).to.include("calls AS (SELECT * FROM all_calls WHERE provider = 'bedrock')");
      }
   });

   it('defaults to 30 inclusive UTC dates and accepts exactly 92 days', () => {
      expect(service.parameters({}, 7, false, new Date('2026-03-01T23:00:00Z'))).to.deep.equal({
         accountId: 7, from: '2026-01-31', to: '2026-03-01' });
      expect(service.parameters({ from: '2026-01-01', to: '2026-04-02' }, 7).from).to.equal('2026-01-01');
      for (const dates of [{ from: '2026-01-01', to: '2026-04-03' }, { from: second, to: first },
         { to: '2026-02-30' }, { from: '11/01/2026' }, { to: [first] }]) {
         expect(() => service.parameters(dates, 7)).to.throw();
      }
   });

   it('keeps fleet mode out of both HTTP queries and skips unfiltered per-row entity lookups', () => {
      const p = service.parameters({ fleet: 'true' }, accountId);
      expect(p).not.to.have.property('fleet');
      for (const sql of [queries.summaryQuery(p), queries.rowsQuery({ ...p, metric: 'held' })]) {
         expect(sql).to.include('e.account_id = :accountId AND');
         expect(sql).to.include('e.ai_attempted_at >= CAST(:from AS date)');
         expect(sql).to.include('updated_at >= CAST(:from AS date)');
         expect(sql).not.to.include('changed_cohorts');
         expect(sql).not.to.include('ds2_effective_entity(');
         expect(sql).not.to.include('ds2_entity_match(');
      }
      expect(queries.rowsQuery({ ...p, metric: 'calls' })).not.to.include('JOIN public.timesheet_entries');
      expect(queries.summaryQuery({ ...p, entityId: 'unassigned' })).to.include('ds2_effective_entity(');
   });

   it('compiles every drill-down with bounded, bound account, date, entity and limit filters', () => {
      for (const metric of queries.metrics) {
         const params = service.parameters({ day: first, entityId: '4', limit: '500', metric }, accountId, true);
         const { sql, bindings } = knex.raw(queries.rowsQuery(params), params).toSQL().toNative();
         expect(params.limit).to.equal(200);
         expect(bindings).to.include.members([accountId, first, 4, 200]);
         expect(sql).to.match(/ORDER BY id LIMIT \$\d+/);
         expect(sql).not.to.include('sanitized_notes');
      }
      const params = { metric: 'errors', entityId: 'unassigned' };
      expect(queries.rowsQuery(params)).to.include('WHERE entity_id IS NULL');
   });

   describe('Admin router', () => {
      let role, app, reads;
      const originals = [auth.verifyJwt, auth.getUserByEmail, auth.getUserRoleByEmail];
      beforeEach(() => {
         role = 'admin'; reads = [];
         auth.verifyJwt = () => ({ sub: 'fixture' });
         auth.getUserByEmail = auth.getUserRoleByEmail = async () => ({ account_id: accountId, user_id: 1, access_level: role });
         app = express();
         app.set('db', { raw: async (sql, p) => {
            reads.push(p);
            return { rows: p.metric ? Array.from({ length: p.limit }, (_, i) => ({
               id: i + 1, reason: 'low_ai_confidence', notes: 'private fixture', ai_payload: {} })) : [] };
         } });
         app.use('/ai-monitoring', requireAuth, router);
      });
      afterEach(() => { [auth.verifyJwt, auth.getUserByEmail, auth.getUserRoleByEmail] = originals; });
      // Exercise the mounted middleware and router without a loopback connection.
      const get = (path, authenticated = true) => new Promise((resolve, reject) => {
         const req = new IncomingMessage(null);
         req.method = 'GET';
         req.url = '/ai-monitoring/' + path;
         if (authenticated) req.headers.authorization = 'Bearer fixture';
         const res = new ServerResponse(req);
         res.end = body => resolve({ status: res.statusCode, body: JSON.parse(body) });
         app.handle(req, res, err => reject(err || new Error('Unhandled request')));
      });

      it('requires authentication, Admin privileges and matching tenant on both routes', async () => {
         for (const route of ['summary','rows']) {
            expect((await get(route + '/7/1', false)).status).to.equal(401);
            role = 'manager';
            expect((await get(route + '/7/1')).status).to.equal(403);
            role = 'admin';
            expect((await get(route + '/8/1')).status).to.equal(403);
         }
         expect(reads).to.have.length(0);
         expect((await get('summary/7/1')).status).to.equal(200);
      });

      it('returns at most 200 IDs and reason codes and honors narrower limits', async () => {
         const path = 'rows/7/1?metric=held&day=' + first + '&reason=low_ai_confidence&entityId=4';
         const result = await get(path + '&limit=500');
         expect(result.status).to.equal(200);
         expect(result.body).to.have.length(200);
         expect(result.body[0]).to.deep.equal({ id: 1, reason: 'low_ai_confidence' });
         expect(reads[0]).to.include({ accountId, from: first, to: first, entityId: 4, limit: 200 });
         expect((await get(path + '&limit=1')).body).to.have.length(1);
      });

      it('rejects invalid range, limit, entity and metric before reading the database', async () => {
         for (const url of ['summary/7/1?from=2026-01-01&to=2026-04-03', 'rows/7/1?metric=x',
            'rows/7/1?metric=calls&entityId=-1', 'rows/7/1?metric=judge&limit=no', 'rows/7/1?day=tomorrow&metric=held']) {
            expect((await get(url)).status).to.equal(400);
         }
         expect(reads).to.have.length(0);
      });
   });
});
