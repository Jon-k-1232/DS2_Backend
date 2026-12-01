const { trimSheetRange } = require('../../src/timeTrackerValidation/trimSheetRange');

describe('trimSheetRange', () => {
   it('keeps the recorded start and includes zero and false while ignoring trailing empty cells', () => {
      const sheet = {
         '!ref': 'B2:XFD1048576',
         '!merges': [{ s: { r: 0, c: 0 }, e: { r: 999, c: 999 } }],
         A1: { t: 's', v: 'before the recorded start' },
         B2: { t: 's', v: 'employee' },
         B8: { t: 'n', v: 0 },
         AA3: { t: 'b', v: false },
         AB12: { t: 's', v: '' },
         AC15: { t: 's', v: ' \t\n ' },
         AD25: { t: 'z', v: null },
         XFD1048576: { t: 'z', s: { numFmt: '0' } }
      };
      trimSheetRange(sheet);
      expect(sheet['!ref']).to.equal('B2:AA8');
   });

   it('counts an error cell that has no value', () => {
      const sheet = {
         '!ref': 'A1:I1048576',
         A1: { t: 's', v: 'employee' },
         B7: { t: 'e', f: 'FILTER(G6,G6<0)', w: '#CALC!', v: undefined }
      };
      trimSheetRange(sheet);
      expect(sheet['!ref']).to.equal('A1:B7');
   });

   it('keeps cells stored beyond the original range outside the trimmed range', () => {
      const sheet = {
         '!ref': 'A1:C5',
         A1: { t: 's', v: 'employee' },
         B3: { t: 'n', v: 1 },
         D2: { t: 's', v: 'beyond the last column' },
         A9: { t: 's', v: 'beyond the last row' }
      };
      trimSheetRange(sheet);
      expect(sheet['!ref']).to.equal('A1:B3');
   });

   it('ignores an out-of-range cell when finding both the last row and the last column', () => {
      const sheet = {
         '!ref': 'A1:I1048576',
         A1: { t: 's', v: 'employee' },
         J1048576: { t: 's', v: 'beyond the last column' }
      };
      trimSheetRange(sheet);
      expect(sheet['!ref']).to.equal('A1');
   });

   it('collapses a recorded blank range to its start and preserves a sheet without a range', () => {
      const blank = { '!ref': 'A1:I1048576' };
      trimSheetRange(blank);
      expect(blank['!ref']).to.equal('A1');
      const offsetBlank = { '!ref': 'B2:I1048576' };
      trimSheetRange(offsetBlank);
      expect(offsetBlank['!ref']).to.equal('B2');
      const empty = {};
      trimSheetRange(empty);
      expect(empty).not.to.have.property('!ref');
   });
});
