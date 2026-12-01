/**
 * Account Audit retainer summary with adjustment events (pure-function level).
 *
 * total_prepaid_lifetime used to be starting_amount − transferred_in, so credit
 * an admin added with an upward adjustment never counted as prepaid even though
 * the draws against it counted as drawn. Synthetic ledgers only — no DB.
 */
const { expect } = require('chai');
const { auditCustomerLedger } = require('../../../src/endpoints/accountAudit/account-audit-logic');

const customer = { customer_id: 7, display_name: 'Retainer Event Test', is_customer_active: true };

const retainerRow = (id, parentId, current, createdAt) => ({
   retainer_id: id,
   parent_retainer_id: parentId,
   starting_amount: -100,
   current_amount: current,
   is_retainer_active: current < 0,
   created_at: createdAt
});
const event = (id, snapshotId, kind, direction, amount, before, after) => ({
   event_id: id,
   root_retainer_id: 1,
   snapshot_id: snapshotId,
   kind,
   direction,
   amount,
   balance_delta: direction === 'increase' ? -amount : amount,
   available_before: before,
   available_after: after,
   event_date: '2026-02-01',
   reason: 'Synthetic correction',
   method: kind === 'refund' ? 'Check' : null,
   reference: kind === 'refund' ? 'R-1' : null,
   created_at: '2026-02-01T12:00:00Z'
});

const run = (retainers, retainerEvents) => auditCustomerLedger({ customer, invoices: [], payments: [], writeoffs: [], transactions: [], retainers, retainerEvents });

describe('auditCustomerLedger — retainer summary with adjustment events', () => {
   it('counts a +$50 adjustment as prepaid: $100 + $50 − a $120 draw = $30 left', () => {
      const { retainers: summary, totals } = run(
         [retainerRow(1, null, -100, '2026-01-01T00:00:00Z'), retainerRow(2, 1, -150, '2026-02-01T12:00:00Z'), retainerRow(3, 1, -30, '2026-03-01T00:00:00Z')],
         [event(1, 2, 'adjustment', 'increase', 50, 100, 150)]
      );
      expect(summary.total_prepaid_lifetime).to.equal(150);
      expect(summary.breakdown[0].drawn_to_date).to.equal(120);
      expect(summary.retainer_drawn).to.equal(120);
      expect(summary.retainer_available).to.equal(30);
      expect(totals.retainer_total_prepaid_lifetime).to.equal(150);
      expect(totals.retainer_drawn).to.equal(120);
      expect(totals.retainer_available).to.equal(30);
      // prepaid − drawn − available: nothing left unexplained.
      expect(summary.total_prepaid_lifetime - summary.retainer_drawn - summary.retainer_available).to.equal(0);
   });

   it('does not count refunds or downward adjustments as prepaid', () => {
      const { retainers: summary } = run(
         [retainerRow(1, null, -100, '2026-01-01T00:00:00Z'), retainerRow(2, 1, -60, '2026-02-01T12:00:00Z'), retainerRow(3, 1, -50, '2026-02-02T12:00:00Z')],
         [event(1, 2, 'refund', 'decrease', 40, 100, 60), event(2, 3, 'adjustment', 'decrease', 10, 60, 50)]
      );
      expect(summary.total_prepaid_lifetime).to.equal(100);
      expect(summary.breakdown[0].drawn_to_date).to.equal(0);
      expect(summary.retainer_available).to.equal(50);
   });
});
