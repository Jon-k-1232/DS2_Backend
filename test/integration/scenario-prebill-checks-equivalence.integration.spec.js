'use strict';
// Create invoices pre-bill checks against Postgres: the current load (set-based grid lines, narrowed to the columns the
// detectors read, unordered) and the current logic must return what the code before them returned.
// Reference: test/endpoints/accountAudit/_prebillReference.js (verbatim old code; its lines query calls
// public.ds2_effective_entity per row). Needs the clean-room scenario database, like the other scenario specs.
//
// Data (clean-room account 1, dummy names): two extra businesses next to the default one; a client with a statement
// finalized (its lines are locked), work in two businesses, a line whose notes name another tax year, and a line held
// back (not billable); a client whose job is marked not billable; a client whose job category belongs to another
// business; a client whose job belongs to another business (the pricing view hides it); a client with a line that has no job;
// a client deactivated after it had work; a client with nothing at all.
const { Scenario, ok, expect } = require('./_scenario');
const { fixtureMaintenance } = require('./_sent-fixture');
const scope = require('../../src/endpoints/billingEntities/entity-context');
const queries = require('../../src/endpoints/accountAudit/explain/explain-queries');
const logic = require('../../src/endpoints/accountAudit/explain/explain-logic');
const { workPeriod } = require('../../src/endpoints/invoice/workPeriod');
const { billingDateToday } = require('../../src/endpoints/invoice/billingDate');
const { preBillChecksBefore, loadPreBillRowsBefore, slim } = require('../endpoints/accountAudit/_prebillReference');

const entries = map => [...map.entries()];
const byJson = rows => rows.map(r => JSON.stringify(r)).sort();

describe('pre-bill checks: current code against the frozen reference, on Postgres', function () {
   this.timeout(300000);
   const s = new Scenario();
   const customers = {};
   let businesses, period, rows;

   before(async () => {
      await s.boot();
      const base = await s.db('billing_entities').where({ account_id: 1, is_default: true }).first();
      const make = async (name, prefix) => ok(await s.post('/billing-entities', { name, legal_name: name, invoice_prefix: prefix, reason: 'Pre-bill equivalence' })).entity;
      const second = await make('Prebill Advisory', 'PBA'), third = await make('Prebill Tax', 'PBT');
      businesses = [base.billing_entity_id, second.billing_entity_id, third.billing_entity_id];
      // Job type 1's label starts with a year, so a note naming another year is a wrong-year line.
      await s.db('customer_job_types').where({ account_id: 1, job_type_id: 1 }).update({ job_description: '2025 Prebill Return' });

      // A: a locked line (finalized), then unbilled work in two businesses, a wrong-year note and a held-back line.
      const a = customers.a = await s.customer('Prebill A');
      const jobA = await s.job(a);
      await s.work(a, jobA, 11);
      await s.finalize([a]);
      await s.work(a, jobA, 20);
      await s.work(a, jobA, 15, { entityId: second.billing_entity_id });
      await s.work(a, jobA, 30, { detailedJobDescription: 'prepared the 2024 return' });
      await s.work(a, jobA, 5, { isTransactionBillable: false });
      // B: the job is marked not billable (a rule reason on its unbilled line).
      const b = customers.b = await s.customer('Prebill B');
      const jobB = await s.job(b);
      await s.work(b, jobB, 40);
      // C: the job belongs to another business: the pricing view hides it, so its line is not priced and not loaded.
      const c = customers.c = await s.customer('Prebill C');
      const jobC = await s.job(c);
      await s.work(c, jobC, 25);
      // D: job type 2's category belongs to another business: a wrong-business line.
      const d = customers.d = await s.customer('Prebill D');
      const jobD = await s.job(d, 2);
      await s.work(d, jobD, 35);
      // G: a line with no job. E: deactivated after it had work. F: nothing at all.
      const g = customers.g = await s.customer('Prebill G');
      const jobG = await s.job(g);
      const lineG = await s.work(g, jobG, 7);
      const e = customers.e = await s.customer('Prebill E');
      await s.work(e, await s.job(e), 9);
      customers.f = await s.customer('Prebill F');

      await fixtureMaintenance(s.db, 1, async trx => {
         await trx('customer_jobs').where({ account_id: 1, customer_id: b.id }).update({ is_billable: false });
         await trx('customer_jobs').where({ account_id: 1, customer_id: c.id }).update({ billing_entity_id: second.billing_entity_id });
         const type2 = await trx('customer_job_types').where({ account_id: 1, job_type_id: 2 }).first();
         await trx('customer_job_categories').where({ account_id: 1, customer_job_category_id: type2.customer_job_category_id }).update({ billing_entity_id: third.billing_entity_id });
         await trx('customer_transactions').where({ account_id: 1, transaction_id: lineG.transaction_id }).update({ customer_job_id: null });
         await trx('customers').where({ account_id: 1, customer_id: e.id }).update({ is_customer_active: false });
      });

      period = workPeriod(undefined, billingDateToday());
      // Every client in every business and in none, as the grid could list them. A far-future work-through date makes
      // every unbilled line "late" (client B keeps an old one, so it has scopes without that code); client F, which has
      // no work, has an open draft in the default business.
      rows = Object.values(customers).flatMap(x => [...businesses, null].map((entity, i) =>
         ({ customer_id: x.id, billing_entity_id: entity, lastWorkThrough: x.id === customers.b.id ? '2000-01-01' : '2999-12-31',
            openDraftId: x.id === customers.f.id && i === 0 ? 77 : null })));
   });
   after(async () => { await s.close(); });

   const both = async (checkedRows, accountId = 1) => s.appDb.transaction(async trx => ({
      before: await loadPreBillRowsBefore(trx, accountId, checkedRows, { period }),
      after: await queries.loadPreBillRows(trx, accountId, checkedRows, { period })
   }), { isolationLevel: 'repeatable read' });

   it('loads the same lines, statements and bill-day write-offs', async () => {
      const { before, after } = await both(rows);
      expect(before.lines.length, 'the fixture must produce unbilled lines').to.be.greaterThan(3);
      // Same set of lines; the new rows carry only the detector columns and no order, so compare as sorted JSON of the projection.
      expect(byJson(after.lines)).to.deep.equal(byJson(before.lines.map(slim)));
      expect(after.statements).to.deep.equal(before.statements);
      expect(after.writeoffs).to.deep.equal(before.writeoffs);
      // The edge cases did what the fixture says they do.
      const ids = new Set(before.lines.map(l => l.customer_id));
      expect(ids.has(customers.c.id), 'a line on a job the pricing view hides is not loaded').to.equal(false);
      expect(ids.has(customers.g.id), 'a line with no job is not loaded').to.equal(false);
      expect(ids.has(customers.f.id)).to.equal(false);
      expect(before.lines.every(l => l.customer_invoice_id == null && l.is_transaction_billable === true), 'locked and held-back lines are not loaded').to.equal(true);
   });

   it('gives every client and business the same checks, with and without the legacy gate', async () => {
      const { before, after } = await both(rows);
      const seen = new Set();
      for (const legacyGate of [false, true]) {
         const expected = preBillChecksBefore({ rows, ...before, legacyGate });
         const actual = logic.preBillChecks({ rows, ...after, legacyGate });
         expect(entries(actual)).to.deep.equal(entries(expected));
         // New logic over the old load, old logic over the new load: each half is equivalent on its own.
         expect(entries(logic.preBillChecks({ rows, ...before, legacyGate }))).to.deep.equal(entries(expected));
         expect(entries(preBillChecksBefore({ rows, ...after, legacyGate }))).to.deep.equal(entries(expected));
         for (const v of actual.values()) v.codes.forEach(code => seen.add(code));
      }
      for (const code of ['unbilled_not_billable_type', 'wrong_business_job', 'wrong_year_job', 'late_work', 'open_draft']) expect(seen.has(code), code).to.equal(true);
   });

   it('an empty account and a client with no work: no lines, every client clean, same as before', async () => {
      const none = await both(rows, 987654321);
      expect(none.before).to.deep.equal({ lines: [], statements: [], writeoffs: [] });
      expect(none.after).to.deep.equal(none.before);
      const nothing = rows.filter(r => r.customer_id === customers.f.id && r.openDraftId == null);
      const { before, after } = await both(nothing);
      expect(after.lines).to.deep.equal(before.lines);
      expect(entries(logic.preBillChecks({ rows: nothing, ...after }))).to.deep.equal(entries(preBillChecksBefore({ rows: nothing, ...before })));
      expect(entries(logic.preBillChecks({ rows: [], lines: [] }))).to.deep.equal([]);
      expect((await queries.loadPreBillRows(s.appDb, 1, [], { period }))).to.deep.equal({ lines: [], statements: [], writeoffs: [] });
   });

   it('GET /invoices/createInvoice/AccountsWithBalance returns the same response body as with the old load and logic', async () => {
      const url = '/invoices/createInvoice/AccountsWithBalance/1/1';
      const current = ok(await s.get(url));
      const originalLoad = queries.loadPreBillRows, originalChecks = logic.preBillChecks;
      let reference;
      try {
         // explain-service reads both through the module objects, so this swaps only the pre-bill phase.
         queries.loadPreBillRows = loadPreBillRowsBefore;
         logic.preBillChecks = preBillChecksBefore;
         reference = ok(await s.get(url));
      } finally {
         queries.loadPreBillRows = originalLoad;
         logic.preBillChecks = originalChecks;
      }
      const grid = body => body.outstandingBalanceList.activeOutstandingBalancesData.activeOutstandingBalances;
      expect(grid(current).length, 'the grid lists clients').to.be.greaterThan(2);
      expect(grid(current).every(r => r.checks.status === 'ok')).to.equal(true);
      expect(grid(current).some(r => r.checks.count > 0), 'some client has a check').to.equal(true);
      expect(current).to.deep.equal(reference);
      expect(JSON.stringify(current)).to.equal(JSON.stringify(reference));
   });
});
