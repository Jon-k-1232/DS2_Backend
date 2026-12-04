'use strict';
// Explain, the Account audit and the legacy AR plan on a client with 20,000 transactions (_syntheticCustomer): the
// numbers are the ones the synthetic ledger was built to have, and each in-memory computation stays well under a
// generous time bound (2 s). The legacy derive is also compared with its previous (quadratic) implementation.
const { performance } = require('node:perf_hooks');
const explainService = require('../../../src/endpoints/accountAudit/explain/explain-service');
const { auditCustomerLedger } = require('../../../src/endpoints/accountAudit/account-audit-logic');
const legacy = require('../../../src/endpoints/payments/legacy-obligations');
const { day } = require('../../../src/endpoints/payments/receipt-values');
const { build, legacyLedger, EXPECTED } = require('./_syntheticCustomer');

const BOUND_MS = 2000;
const timed = fn => { const started = performance.now(); const value = fn(); return { value, ms: performance.now() - started }; };

// legacy-obligations.derive before this change, verbatim apart from formatting: one Array.find per payment over
// every invoice, every parent and every open obligation. The reference for "unchanged output".
const money = n => Math.round(Number(n || 0) * 100);
const at = row => { const saved = row.created_at_exact || row.created_at; return saved == null ? '' : legacy.instant(saved); };
const isParent = r => r.parent_invoice_id == null || r.parent_invoice_id === r.customer_invoice_id;
const candidateOf = p => ({ original_invoice_id: p.customer_invoice_id, invoice_number: p.invoice_number, obligation_date: day(p.invoice_date), due_date: p.due_date ? day(p.due_date) : null,
   grossCents: money(p.total_charges), adjustmentCents: money(p.total_write_offs), faceCents: Math.max(0, money(p.total_charges) + money(p.total_write_offs)) });
function previousDerive(invoices, billedCents, { asOf, payments = [] } = {}) {
   const parents = invoices.filter(r => isParent(r) && day(r.invoice_date) <= asOf)
      .sort((a, b) => day(a.invoice_date).localeCompare(day(b.invoice_date)) || at(a).localeCompare(at(b)) || a.customer_invoice_id - b.customer_invoice_id);
   const candidates = parents.map(candidateOf).filter(p => p.faceCents > 0);
   const gross = candidates.reduce((s, p) => s + p.faceCents, 0), target = Math.max(0, billedCents);
   let reductions = Math.max(0, gross - target);
   const exactReductions = [];
   const remaining = candidates.map(p => ({ ...p, openCents: p.faceCents }));
   for (const payment of payments) {
      if (Number(payment.payment_amount) >= 0 || !payment.customer_invoice_id) continue;
      const snapshot = invoices.find(i => i.customer_invoice_id === payment.customer_invoice_id), root = parents.find(i => i.customer_invoice_id === (snapshot?.parent_invoice_id || snapshot?.customer_invoice_id));
      if (!root || money(root.beginning_balance) !== 0) continue;
      const open = remaining.find(o => o.original_invoice_id === root.customer_invoice_id); if (!open) continue;
      const applied = Math.min(open.openCents, reductions, -money(payment.payment_amount)); if (applied <= 0) continue;
      open.openCents -= applied; reductions -= applied; exactReductions.push({ paymentId: payment.payment_id, invoiceId: root.customer_invoice_id, amountCents: applied });
   }
   const obligations = remaining.flatMap(p => { const applied = Math.min(reductions, p.openCents); reductions -= applied; return p.openCents > applied ? [{ ...p, openCents: p.openCents - applied, source_kind: 'legacy_reconstructed', derivation_label: 'Reconstructed opening; exact independent links then oldest-first estimate' }] : []; });
   const residual = Math.max(0, target - gross);
   if (residual) obligations.push({ original_invoice_id: parents[0]?.customer_invoice_id || null, invoice_number: parents[0]?.invoice_number || 'Unresolved legacy opening', obligation_date: parents[0] ? day(parents[0].invoice_date) : null, due_date: null, faceCents: residual, openCents: residual, source_kind: 'legacy_unresolved', derivation_label: parents.length ? 'Legacy unresolved opening; oldest verifiable statement date' : 'Legacy unresolved opening; unknown age' });
   return { version: 2, asOf, billedCents, statementCreditCents: Math.max(0, -billedCents), incrementalChargeCents: gross, inferredReductionCents: Math.max(0, gross - target) - exactReductions.reduce((n, r) => n + r.amountCents, 0), exactReductions, unresolvedCents: residual, obligations,
      basis: 'Reconstructed opening only. Original statement charges exclude balance forward. Historical reductions are a disclosed FIFO estimate, not newly recorded cash.', sources: invoices };
}

describe('Explain at scale: a synthetic client with 20,000 transactions', function () {
   this.timeout(30000);
   let data;
   before(() => { data = build(); });

   it('is the client it describes', () => {
      expect(data.rows.transactions).to.have.length(EXPECTED.transactions);
      expect(data.lines).to.have.length(EXPECTED.transactions);
      expect(data.statements).to.have.length(EXPECTED.statements);
      expect(data.rows.payments).to.have.length(EXPECTED.payments);
   });

   it('explains it in memory within the bound, with the numbers the ledger was built to have', () => {
      const { value: part, ms } = timed(() => explainService.explainScope(data.explainInput()));
      expect(ms, `explainScope took ${Math.round(ms)} ms`).to.be.below(BOUND_MS);
      expect(part.auditBalance).to.equal(EXPECTED.auditBalance);
      expect(part.audit.totals.outstanding_invoices).to.equal(EXPECTED.outstanding);
      expect(part.audit.totals.unbilled_payments).to.equal(EXPECTED.unbilledPayments);
      expect(part.unbilled).to.deep.equal({ lines: EXPECTED.unbilledLines, hours: EXPECTED.unbilledHours, amount: EXPECTED.unbilledAmount });
      // One timeline entry per statement, each reconciling to the cent; the newest still owes $1,800.
      expect(part.entries).to.have.length(EXPECTED.statements);
      expect(part.entries.filter(e => !e.reconciles).map(e => e.number)).to.deep.equal([]);
      expect(part.entries.at(-1)).to.include({ number: 'INV-240', balanceAfter: EXPECTED.outstanding });
      // No drift anywhere: each chain's latest snapshot is the one created last (microseconds), not the highest id.
      expect(part.audit.discrepancies.map(d => d.kind)).to.deep.equal(['unlinked_payments']);

      const issue = code => part.issues.filter(i => i.code === code);
      const [rules] = issue('unbilled_not_billable_type');
      expect(rules).to.include({ refCount: EXPECTED.ruleLines, amount: EXPECTED.ruleLines * 50, affectsNextStatement: true });
      expect(rules.refs).to.have.length(25);
      expect(rules.nextStatement).to.deep.equal({ lines: EXPECTED.ruleLines, amount: EXPECTED.ruleLines * 50 });
      expect(issue('wrong_year_job').map(i => [i.stage, i.refCount])).to.deep.equal([['issued', EXPECTED.wrongYearLines]]);
      expect(issue('unlinked_payments').map(i => i.amount)).to.deep.equal([EXPECTED.unbilledPayments]);
   });

   it('assembles the same response twice, with the audit balance as the "now" figure (no engine read here)', () => {
      const run = () => {
         const body = explainService.assemble({ customer: data.customer, customerId: data.customer.customer_id, entityId: 1,
            parts: [{ entity: data.entity, ...explainService.explainScope(data.explainInput()) }] });
         delete body.generatedAt;
         return body;
      };
      const first = run();
      expect(run()).to.deep.equal(first);
      const now = first.timeline.at(-1);
      expect(now).to.include({ kind: 'now', balance: EXPECTED.auditBalance, balanceSource: 'audit', auditBalance: EXPECTED.auditBalance });
      expect(first.timeline).to.have.length(EXPECTED.statements + 1);
   });

   it('runs the Account audit with its full chronological ledger within the bound', () => {
      const { value: audit, ms } = timed(() => auditCustomerLedger({ customer: data.customer, ...data.rows, ...data.period }));
      expect(ms, `auditCustomerLedger took ${Math.round(ms)} ms`).to.be.below(BOUND_MS);
      expect(audit.totals.audit_balance).to.equal(EXPECTED.auditBalance);
      expect(audit.ledger).to.have.length(EXPECTED.transactions + EXPECTED.statements + EXPECTED.payments + EXPECTED.writeoffs);
      expect(audit.ledger.at(-1).running_balance).to.equal(EXPECTED.ledgerFinal);
      expect(audit.ledger.some(e => 'sort_ts' in e)).to.equal(false);
      const outOfOrder = audit.ledger.findIndex((e, i) => i > 0 && e.date < audit.ledger[i - 1].date);
      expect(outOfOrder).to.equal(-1);
   });
});

describe('legacy AR plan (derive) at scale', function () {
   this.timeout(30000);

   it('matches the previous implementation exactly and stays within the bound', () => {
      const { invoices, payments, billedCents, asOf } = legacyLedger();
      const now = timed(() => legacy.derive(invoices, billedCents, { asOf, payments }));
      expect(now.ms, `derive took ${Math.round(now.ms)} ms`).to.be.below(BOUND_MS);
      expect(now.value).to.deep.equal(previousDerive(invoices, billedCents, { asOf, payments }));
      // Exact links for the 1,000 parents with no brought-forward balance (4 payments each), FIFO for the rest.
      expect(now.value.exactReductions).to.have.length(4000);
      expect(now.value.inferredReductionCents).to.be.above(0);
   });

   it('keeps first-match semantics for duplicate ids and missing rows', () => {
      const invoices = [
         { customer_invoice_id: 1, parent_invoice_id: null, invoice_number: 'A', invoice_date: '2020-01-01', created_at_exact: '2020-01-01 09:00:00', total_charges: '100', total_write_offs: '0', beginning_balance: '0' },
         { customer_invoice_id: 1, parent_invoice_id: null, invoice_number: 'A-dup', invoice_date: '2020-01-01', created_at_exact: '2020-01-01 09:00:01', total_charges: '100', total_write_offs: '0', beginning_balance: '25' },
         { customer_invoice_id: 2, parent_invoice_id: 1, invoice_number: 'A', invoice_date: '2020-01-01', created_at_exact: '2020-01-02 09:00:00', total_charges: '100', total_write_offs: '0', beginning_balance: '0' }];
      const payments = [{ payment_id: 1, customer_invoice_id: 2, payment_amount: '-30' }, { payment_id: 2, customer_invoice_id: 99, payment_amount: '-10' },
         { payment_id: 3, customer_invoice_id: null, payment_amount: '-10' }, { payment_id: 4, customer_invoice_id: 1, payment_amount: '5' }];
      const options = { asOf: '2026-12-01', payments };
      expect(legacy.derive(invoices, 5000, options)).to.deep.equal(previousDerive(invoices, 5000, options));
   });
});
