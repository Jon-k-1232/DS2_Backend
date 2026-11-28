'use strict';
const assert = require('assert').strict;
const { buildPrompt } = require('../../../src/endpoints/accountAudit/account-audit-narrative');

// Owner rule: no client names reach any model, Bedrock included.
describe('account audit narrative prompt redaction', () => {
   const result = {
      customer: { customer_id: 42, display_name: 'Alice Anderson', business_name: 'Anderson Holdings LLC', is_commercial: false, is_active: true },
      totals: { audit_balance: 125.5 },
      methodology: 'rolling balance',
      invoice_breakdown: [{ invoice_number: 'INV-2026-00001', invoice_date: '2026-01-31', parent_total_amount_due: 125.5, paid_against_invoice: 0, writeoffs_against_invoice: 0, expected_remaining: 125.5, actual_remaining_used: 125.5, is_paid_in_full_db: false }],
      retainers: { total_chains: 1, total_prepaid_lifetime: 500, retainer_available: 200, retainer_drawn: 300, transferred_in: 0, transferred_out: 0,
         breakdown: [{ retainer_id: 7, display_name: 'Alice Anderson retainer', type_of_hold: 'Retainer', starting_amount: 500, current_amount: 200, drawn_to_date: 300, refunded_to_date: 0, adjustments_to_date: 0, transferred_in: 0, transferred_out: 0, is_active: true, is_cancelled: false, events: [{ note: 'Called Alice Anderson about the deposit' }] }] },
      discrepancies: [{ kind: 'invoice_remaining_drift', severity: 'low', detail: 'INV-2026-00001 remaining differs by $0.00', diff_amount: 0 }]
   };

   it('sends no client names, ids or retainer notes', () => {
      const prompt = buildPrompt(result);
      for (const text of ['Alice', 'Anderson', 'Holdings', 'Called', '"customer_id"', 'display_name', 'events']) assert.equal(prompt.includes(text), false, `prompt leaked ${text}`);
   });

   it('keeps the numbers, flags and invoice numbers the summary needs', () => {
      const payload = JSON.parse(buildPrompt(result));
      assert.deepEqual(payload.customer, { is_commercial: false, is_active: true });
      assert.equal(payload.retainers.breakdown[0].current_amount, 200);
      assert.equal(payload.invoice_breakdown[0].invoice_number, 'INV-2026-00001');
      assert.equal(payload.discrepancies.length, 1);
   });
});
