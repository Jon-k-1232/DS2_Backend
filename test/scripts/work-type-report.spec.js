const { expect } = require('chai');
const { labelKey, markdown } = require('../../scripts/billing-rules/work-type-report');

describe('work-type cleanup report', () => {
   it('treats plural and reordered labels as the same name', () => {
      expect(labelKey('Quickbooks')).to.equal(labelKey('QuickBooks'));
      expect(labelKey('Time Sheets Update')).to.equal(labelKey('update time sheet'));
      expect(labelKey('Phone Call')).not.to.equal(labelKey('Teleconference'));
   });

   it('prints names and counts only, with the billable share of client work', () => {
      const a = { id: 1, label: 'Phone Call', active: true, uses: 10, recent: 8, clientUses: 4, billable: 3, last_used: '2026-11-20' };
      const b = { id: 2, label: 'Teleconference', active: false, uses: 0, recent: 0, clientUses: 0, billable: 0, last_used: null };
      const md = markdown({ types: [a, b], names: [], pairs: [{ a, b, same: 2, cos: 0.71 }], internalCount: 2 }, '2025-01-01');
      expect(md).to.include('| Phone Call (#1) | 8 | Teleconference (#2, inactive) | 0 | 2 | 0.71 |');
      expect(md).to.include('| Phone Call (#1) | yes | 10 | 8 | 75% | 2026-11-20 |');
      expect(md).to.include('| Teleconference (#2) | no | 0 | 0 | — | never |');
      expect(md).to.include("leaves out the firm's own 2 internal client(s)");
   });
});
