const { performance } = require('perf_hooks');
const { expect } = require('chai');
const { buildClean } = require('../fixtures/buildTrackerFixtures');
const withTrackerRange = require('../fixtures/withTrackerRange');
const accountUserService = require('../../src/endpoints/user/user-service');
const { validateUploadedTracker } = require('../../src/timeTrackerValidation/validateUploadedTracker');

const validate = fileBuffer => validateUploadedTracker({
   db: null, accountID: 9001, userID: 90011, today: new Date(2026, 4, 2),
   originalFileName: 'tracker.xlsx', fileBuffer
});

const validateRange = async (plain, range) => {
   const buffer = await withTrackerRange(plain, range);
   const start = performance.now();
   const result = await validate(buffer);
   expect(performance.now() - start, 'validation (ms)').to.be.lessThan(500);
   return result;
};

describe('validateUploadedTracker with inaccurate worksheet dimensions', () => {
   let originalGetActive;
   let plain;
   let baseline;
   let invalid;
   let invalidBaseline;

   before(async () => {
      originalGetActive = accountUserService.getActiveAccountUsers;
      accountUserService.getActiveAccountUsers = async () => [
         { user_id: 90011, display_name: 'Eliza Smith', email: 'eliza@example.com' }
      ];
      const workbook = buildClean();
      // Leave row 7 empty so sequentially renumbering entries would be visible.
      workbook.getWorksheet('Time').getRow(7).values = [];
      plain = await workbook.xlsx.writeBuffer();
      baseline = await validate(plain);
      expect(baseline.errors).to.deep.equal([]);
      expect(baseline.entries.map(e => e.source_row)).to.deep.equal([6, ...Array.from({ length: 43 }, (_, i) => i + 8)]);

      const sheet = workbook.getWorksheet('Time');
      sheet.getCell('G8').value = null;
      sheet.getCell('G50').value = null;
      invalid = await workbook.xlsx.writeBuffer();
      invalidBaseline = await validate(invalid);
      expect(invalidBaseline.errors).to.have.lengthOf(2);
      expect(invalidBaseline.errors[0]).to.match(/column "Duration" at row 8\b/);
      expect(invalidBaseline.errors[1]).to.match(/column "Duration" at row 50\b/);
   });

   after(() => { accountUserService.getActiveAccountUsers = originalGetActive; });

   it('preserves plain-file results for a whole-sheet range in under 500 ms per validation', async () => {
      expect(await validateRange(plain, 'A1:XFD1048576')).to.deep.equal(baseline);
      expect(await validateRange(invalid, 'A1:XFD1048576')).to.deep.equal(invalidBaseline);
   });

   it('reads entries and reports errors only through recorded row 49 in under 500 ms per validation', async () => {
      const result = await validateRange(plain, 'A1:I49');
      expect(result.entries).to.deep.equal(baseline.entries.filter(entry => entry.source_row <= 49));
      expect(result.errors).to.deep.equal(baseline.errors);

      const invalidResult = await validateRange(invalid, 'A1:I49');
      expect(invalidResult.errors).to.deep.equal([invalidBaseline.errors[0]]);
      expect(invalidResult.entries).to.deep.equal([]);
   });
});
