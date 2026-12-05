/**
 * Upload validation for prod-layout trackers (employee in B1, dates in B2/B3,
 * header on line 5: Date · Entity · Category · Company Name · First Name ·
 * Last Name · Duration · Time Range · Notes). Workbooks are built in memory.
 */
const xlsx = require('xlsx');
const { format } = require('util');
const { performance } = require('perf_hooks');
const accountUserService = require('../../../src/endpoints/user/user-service');
const { validateUploadedTracker } = require('../../../src/timeTrackerValidation/validateUploadedTracker');
const { parseDurationMinutes } = require('../../../src/endpoints/timesheets/timesheetProcessingLogic/validations/parseDuration');
const { resolveHeaderColumns } = require('../../../src/endpoints/timesheets/timesheetProcessingLogic/validations/csvHeaderPropertyConfig');
const { detectNonWorkReason, isLunchBreakCategory } = require('../../../src/timeTrackerValidation/nonWorkEntries');
const { checkDescriptions } = require('../../../src/timeTrackerValidation/checkDescriptions');

const SERIAL_BASE = Date.UTC(1899, 11, 30);
const serial = iso => Math.round((Date.parse(`${iso}T00:00:00Z`) - SERIAL_BASE) / 86400000);
const HEADERS = ['Date', 'Entity', 'Category', 'Company Name', 'First Name', 'Last Name', 'Duration', 'Time Range', 'Notes'];
const TODAY = new Date('2026-05-15T12:00:00');

const row = ({
   date = '2026-04-28',
   entity = 'James F. Kimmel & Associates',
   category = 'Tax Return Preparation',
   company = 'Acme Corp',
   first = '',
   last = '',
   duration = 60,
   range = '8:00-9:00',
   notes = 'Prepared 1040 and reviewed schedules'
} = {}) => [typeof date === 'string' ? serial(date) : date, entity, category, company, first, last, duration, range, notes];

const buildTracker = ({ employee = 'Joe Cook', start = '2026-04-27', end = '2026-05-01', headers = HEADERS, rows = [row()], ref } = {}) => {
   const aoa = [['Employee Name', employee], ['Time Tracker Start Date', serial(start)], ['Time Tracker End Date', serial(end)], [], headers, ...rows];
   const wb = xlsx.utils.book_new();
   const ws = xlsx.utils.aoa_to_sheet(aoa);
   if (ref) ws['!ref'] = ref;
   xlsx.utils.book_append_sheet(wb, ws, 'Time');
   return xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

const validateBuffer = (fileBuffer, { today = TODAY } = {}) =>
   validateUploadedTracker({ db: null, accountID: 1, userID: 16, fileBuffer, originalFileName: 'tracker.xlsx', today });
const validate = (opts, options) => validateBuffer(buildTracker(opts), options);

describe('tracker upload validation (prod layout)', () => {
   let originalGetActive;
   before(() => {
      originalGetActive = accountUserService.getActiveAccountUsers;
      accountUserService.getActiveAccountUsers = async () => [{ user_id: 16, display_name: 'Joe Cook', email: 'joe@example.com' }];
   });
   after(() => {
      accountUserService.getActiveAccountUsers = originalGetActive;
   });

   it('accepts a clean prod-layout tracker; Time Range is ignored and each entry carries its spreadsheet row', async () => {
      const result = await validate({ rows: [row(), row({ date: '2026-04-29', duration: '1.5h', notes: 'Second entry' })] });
      expect(result.errors).to.deep.equal([]);
      expect(result.entries).to.have.lengthOf(2);
      expect(result.entries[0]).to.include({ date: '04/28/2026', duration: 60, company_name: 'Acme Corp', source_row: 6, non_work_reason: null });
      expect(result.entries[1]).to.include({ duration: 90, source_row: 7 });
      expect(result.entries[0]).to.not.have.property('time_range');
   });

   it('validates a 35-entry tracker with a full-height recorded range in under 1500 ms', async function () {
      this.timeout(15000); // Writing the inflated worksheet also traverses its recorded range.
      const rows = Array.from({ length: 35 }, () => row());
      const normal = await validate({ rows });
      expect(normal.errors).to.deep.equal([]);
      expect(normal.entries).to.have.lengthOf(35);

      const fileBuffer = buildTracker({ rows, ref: 'A1:I1048576' });
      const start = performance.now();
      const inflated = await validateBuffer(fileBuffer);
      const elapsed = performance.now() - start;
      expect(inflated.entries).to.deep.equal(normal.entries);
      expect(inflated.errors).to.deep.equal(normal.errors);
      expect(elapsed).to.be.lessThan(1500);
   });

   it('keeps spreadsheet row numbers across empty and whitespace-only rows', async () => {
      const result = await validate({ rows: [row(), [], ['  '], row()] });
      expect(result.errors).to.deep.equal([]);
      expect(result.entries.map(entry => entry.source_row)).to.deep.equal([6, 9]);
   });

   describe('Duration', () => {
      it('rejects negative durations instead of billing them as positive amounts', async () => {
         const result = await validate({ rows: [row({ duration: -46 })] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors.join(' ')).to.match(/greater than 0/).and.match(/row 6/);
      });

      it('rejects zero', async () => {
         const result = await validate({ rows: [row({ duration: 0 })] });
         expect(result.errors.join(' ')).to.match(/greater than 0/);
      });

      it('rejects fractional minutes and Excel time-of-day fractions rather than truncating them', async () => {
         const result = await validate({ rows: [row({ duration: 7.5 }), row({ duration: 0.0625 }), row({ duration: '1:30' })] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(3);
         expect(result.errors[0]).to.match(/not a whole number of minutes/).and.match(/row 6/);
         expect(result.errors[1]).to.match(/row 7/);
         expect(result.errors[2]).to.match(/not a recognized number of minutes/).and.match(/row 8/);
      });

      it('parses explicit units', async () => {
         const result = await validate({ rows: [row({ duration: '1.5h' }), row({ duration: '90m' }), row({ duration: '1h 30m' }), row({ duration: ' 45 ' })] });
         expect(result.errors).to.deep.equal([]);
         expect(result.entries.map(e => e.duration)).to.deep.equal([90, 90, 90, 45]);
      });
   });

   describe('entry dates', () => {
      it('rejects a future-dated typo (2058) and names the row', async () => {
         const result = await validate({ rows: [row(), row({ date: '2058-04-28' })] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('04/28/2058').and.contain('row 7').and.contain('04/20/2026 to 05/01/2026');
      });

      it('allows up to 7 days before the tracker start, not 8', async () => {
         const ok = await validate({ rows: [row({ date: '2026-04-20' })] });
         expect(ok.errors).to.deep.equal([]);
         const bad = await validate({ rows: [row({ date: '2026-04-19' })] });
         expect(bad.errors.join(' ')).to.contain('row 6');
      });

      it('rejects dates after the tracker end date', async () => {
         const result = await validate({ rows: [row({ date: '2026-05-02' })] });
         expect(result.errors.join(' ')).to.contain('05/02/2026');
      });

      it('rejects dates after today even inside the tracker window', async () => {
         const result = await validate({ rows: [row({ date: '2026-04-30' })] }, { today: new Date('2026-04-29T09:00:00') });
         expect(result.errors.join(' ')).to.contain('04/20/2026 to 04/29/2026');
      });
   });

   describe('header row', () => {
      it('fails the upload naming a misspelled required header instead of silently dropping the column', async () => {
         const headers = HEADERS.map(h => (h === 'Notes' ? 'Note' : h));
         const result = await validate({ headers });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('missing required column: "Notes"');
      });

      it('names every missing header', async () => {
         const headers = ['Date', 'Entity', 'Company Name', 'First Name', 'Last Name', 'Duration (min)', 'Notes'];
         const result = await validate({ headers, rows: [[serial('2026-04-28'), 'JFK&A', 'Acme Corp', '', '', 60, 'x']] });
         expect(result.errors[0]).to.contain('"Category"').and.contain('"Duration"');
      });

      it('matches headers case- and whitespace-insensitively', async () => {
         const headers = HEADERS.map(h => ` ${h.toUpperCase().replace(' ', '  ')} `);
         const result = await validate({ headers });
         expect(result.errors).to.deep.equal([]);
         expect(result.entries[0].notes).to.equal('Prepared 1040 and reviewed schedules');
      });

      it('rejects a duplicated column', async () => {
         const result = await validate({ headers: [...HEADERS, 'notes'], rows: [[...row(), 'second notes']] });
         expect(result.errors.join(' ')).to.contain('repeats column "Notes"');
      });

      it('does not echo a client name pasted into the header row', async () => {
         const headers = HEADERS.map(h => (h === 'Notes' ? 'Zebra Holdings LLC' : h));
         const result = await validate({ headers });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.deep.equal([
            'The time entry header (spreadsheet line 5) is missing required column: "Notes". ' +
               'Header names must match the template exactly (capitalization and spacing are ignored).'
         ]);
      });

      it('does not echo a client name pasted into B1', async () => {
         const result = await validate({ employee: 'Zebra Holdings LLC' });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.deep.equal(["Employee Name (B1) is not valid or not found. Choose the tracker owner's name in cell B1."]);
      });

      it('resolveHeaderColumns reports columns, missing and duplicates', () => {
         const resolved = resolveHeaderColumns(['date', 'Entity', null, 42, 'Notes', 'NOTES']);
         expect(resolved.columns.map(c => c.header)).to.deep.equal(['Date', 'Entity', 'Notes', 'Notes']);
         expect(resolved.duplicates).to.deep.equal(['Notes']);
         expect(resolved.missing).to.deep.equal(['Category', 'Company Name', 'First Name', 'Last Name', 'Duration']);
      });
   });

   describe('non-work rows', () => {
      it('rejects the workbook and identifies every personal row, including lunch and rows with missing fields', async () => {
         const phrases = ['Vacation', 'Sick day', 'Holiday', 'Personal Appointment', ' LUNCH ', 'lunch break', 'PTO',
            'out of office', 'haircut 2pm', 'hair appointment', 'barber', 'salon', 'dentist appointment for son',
            'dental', 'doctor appointment', 'medical appointment', 'errand', 'errands', 'personal affairs', 'personal business',
            'personal matters', 'gym 1 hour', 'breaks', 'nap', 'school pickup', 'school drop-off', 'family matter',
            'personal banking', 'went to the dentist', 'out for a haircut', 'picked up kids from school', 'doctors appointment'];
         // Fixed reason labels, in the order of the phrases above.
         const labels = ['vacation', 'sick', 'holiday', 'personal', 'lunch', 'lunch', 'pto',
            'out of office', 'haircut', 'haircut', 'barber', 'salon', 'dentist',
            'dentist', 'doctor', 'medical appointment', 'errand', 'errand', 'personal', 'personal',
            'personal', 'gym', 'break', 'nap', 'school run', 'school run', 'family matter',
            'personal', 'dentist', 'haircut', 'school run', 'doctor'];
         const rows = phrases.map((phrase, i) => row(i < 7 ? { category: phrase, duration: '' } : { notes: phrase }));
         const result = await validate({ rows: [row(), [], ...rows, row({ duration: -1 })] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.length(phrases.length + 1);
         expect(result.lineFeedback.map(f => f.row)).to.deep.equal(phrases.map((_, i) => i + 8));
         for (const [i, f] of result.lineFeedback.entries()) {
            expect(f).to.deep.equal({ row: 8 + i, date: '04/28/2026', problem: 'non_work',
               phrase: labels[i],
               message: 'Remove personal time (PTO, lunch, appointments, errands) from your tracker; it is not work.' });
         }
      });

      it('returns a fixed reason label, never the qualifiers or digits the uploader typed', async () => {
         const result = await validate({ rows: [
            row({ notes: 'gym 123456 minutes' }),
            row({ notes: 'dentist appointment for son at 4821 pm' }),
            row({ category: 'barber 987654 hrs' }),
            row({ category: 'Vacation Days Request' }),
            row({ entity: 'Paid Sick Leave Hours' })
         ] });
         expect(result.entries).to.deep.equal([]);
         expect(result.lineFeedback.map(f => f.phrase)).to.deep.equal(['gym', 'dentist', 'barber', 'vacation', 'sick']);
         const payload = JSON.stringify(result).toLowerCase();
         for (const value of ['123456', 'minutes', 'for son', '4821', '987654', 'hrs', 'days request', 'leave hours']) {
            expect(payload).to.not.contain(value);
         }
      });

      it('returns a null date, and never the cell text, when a non-work row has a client name in Date', async () => {
         const originals = { warn: console.warn, log: console.log };
         const output = [];
         // format() prints object fields as the console would, not "[object Object]".
         console.warn = console.log = (...args) => output.push(format(...args));
         // row() turns a string date into a serial, so set the cell directly.
         const rows = ['Lunch', 'Doctor'].map(category => ['Zebra Holdings LLC', ...row({ category }).slice(1)]);
         let result;
         try {
            result = await validate({ rows });
         } finally {
            Object.assign(console, originals);
         }
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(2);
         expect(result.lineFeedback.map(f => [f.row, f.date, f.phrase])).to.deep.equal([[6, null, 'lunch'], [7, null, 'doctor']]);
         expect(JSON.stringify(result)).to.not.contain('Zebra');
         expect(output.join('\n')).to.not.contain('Zebra');
      });

      it('a note that starts with a non-work word reports that word ("Holiday - Thanksgiving", "Vacation day in Sedona")', async () => {
         const result = await validate({ rows: [row({ notes: 'Holiday - Thanksgiving' }), row({ notes: 'Vacation day in Sedona' })] });
         expect(result.lineFeedback.map(f => [f.row, f.phrase])).to.deep.equal([[6, 'holiday'], [7, 'vacation']]);
      });

      it('accepts firm admin and client work, including clients named for personal activities', async () => {
         const notes = ['made deposit', 'scanned and filed', 'staff meeting', 'training', "reviewed client’s personal return",
            'lunch meeting with client', 'Dental office payroll', 'Dental practice bookkeeping', 'Break-even analysis',
            'Barber shop sales tax', 'Salon Bella payroll', 'went to the dentist office to audit payroll',
            'out for a haircut salon inventory audit', 'picked up records from school', 'gym membership sales tax',
            'reviewed and calculated baseline sick pay for client payroll', 'sick pay for client payroll',
            'Vacation rental depreciation', 'Holiday Inn payroll', 'holiday schedule for client staff'];
         const rows = notes.map((text, i) => row({ entity: ['Barber', 'Salon', 'Gym'][i % 3], notes: text }));
         rows.push(row({ category: 'Lunch', notes: 'lunch meeting with client' }));
         rows.push(row({ category: '2025 Personal Tax Return', notes: 'Prepared return' }));
         const result = await validate({ rows });
         expect(result.errors).to.deep.equal([]);
         expect(result.entries).to.have.length(rows.length);
      });

      it('defers empty notes to the enabled description check and keeps the existing off-mode rule', async () => {
         const opts = { rows: [row({ notes: '' })] };
         expect((await validate(opts)).errors.join(' ')).to.include('Notes');
         const result = await validateUploadedTracker({ db: null, accountID: 1, userID: 16, today: TODAY,
            fileBuffer: buildTracker(opts), allowBlankNotes: true });
         expect(result.errors).to.deep.equal([]);
         expect(result.entries[0].notes).to.equal('');
      });
   });

   it('coerces numeric Category / Notes / Company cells to strings instead of aborting with a TypeError', async () => {
      const result = await validate({ rows: [row({ category: 1099, notes: 1040, company: 4 })] });
      expect(result.errors).to.deep.equal([]);
      expect(result.entries[0]).to.include({ category: '1099', notes: '1040', company_name: '4' });
   });

   it('reports every bad row in one pass', async () => {
      const result = await validate({ rows: [row({ duration: -5 }), row(), row({ date: '2027-01-01' }), row({ company: '', first: 'Ann', last: '' })] });
      expect(result.entries).to.deep.equal([]);
      expect(result.errors).to.have.lengthOf(3);
      expect(result.errors.map(e => (e.match(/row (\d+)/) || [])[1])).to.deep.equal(['6', '8', '9']);
   });

   describe('rows missing required values', () => {
      const CLIENT = 'Zebra Holdings LLC';
      const identified = { company: CLIENT, first: 'Quentin', last: 'Marlowe', notes: `Reconciled ledger for ${CLIENT}` };
      const expectNoCellValues = message => {
         for (const value of [CLIENT, 'Zebra', 'Quentin', 'Marlowe', 'Reconciled', 'James F. Kimmel', 'Tax Return Preparation', '8:00-9:00']) {
            expect(message).to.not.contain(value);
         }
      };

      it('says which columns have values when Date is missing, and what to do, without quoting any cell', async () => {
         const result = await validate({ rows: [row(), row({ ...identified, date: null })] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.deep.equal([
            'Spreadsheet row 7 has values in Entity, Category, Company Name, First Name, Last Name, Duration, Time Range and Notes but no Date. ' +
               'If this row is a total or left over, delete it; otherwise add the date. (Missing required value in column "Date" at row 7)'
         ]);
         expectNoCellValues(result.errors[0]);
      });

      it('does the same for a missing Duration', async () => {
         const result = await validate({ rows: [row({ ...identified, duration: null })] });
         expect(result.errors).to.deep.equal([
            'Spreadsheet row 6 has values in Date, Entity, Category, Company Name, First Name, Last Name, Time Range and Notes but no Duration. ' +
               'If this row is a total or left over, delete it; otherwise add the duration. (Missing required value in column "Duration" at row 6)'
         ]);
         expectNoCellValues(result.errors[0]);
      });

      ['Entity', 'Category', 'Notes'].forEach(header => {
         it(`does the same for a missing ${header}`, async () => {
            const result = await validate({ rows: [row({ ...identified, [header.toLowerCase()]: null })] });
            expect(result.errors).to.have.lengthOf(1);
            expect(result.errors[0])
               .to.contain(`but no ${header}. `)
               .and.contain(`otherwise add the ${header.toLowerCase()}.`)
               .and.contain(`column "${header}" at row 6`);
            expectNoCellValues(result.errors[0]);
         });
      });

      it('reports one error per row naming every missing column', async () => {
         const result = await validate({ rows: [row(), [null, null, null, null, null, null, '1.5h']] });
         expect(result.errors).to.deep.equal([
            'Spreadsheet row 7 has a value in Duration but no Date, Entity, Category or Notes. ' +
               'If this row is a total or left over, delete it; otherwise add the date, entity, category and notes. ' +
               '(Missing required value in column "Date" at row 7)'
         ]);
      });

      it('lists blank Notes with the other missing columns when blank notes are allowed', async () => {
         const result = await validateUploadedTracker({ db: null, accountID: 1, userID: 16, today: TODAY, allowBlankNotes: true,
            fileBuffer: buildTracker({ rows: [row({ date: null, notes: null })] }) });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('but no Date or Notes. ').and.contain('otherwise add the date and notes.');
      });

      it('names a leftover value outside the template columns by cell, without its header or value', async () => {
         const leftover = Array(9).fill(null).concat(`${CLIENT} balance`);
         const result = await validate({ headers: [...HEADERS, `${CLIENT} scratch`], rows: [row(), leftover] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.deep.equal([
            'Spreadsheet row 7 has a value in cell J7 but no Date, Entity, Category, Duration or Notes. ' +
               'If this row is a total or left over, delete it; otherwise add the date, entity, category, duration and notes. ' +
               '(Missing required value in column "Date" at row 7)'
         ]);
         expectNoCellValues(result.errors[0]);
         expect(result.errors[0]).to.not.contain('scratch').and.not.contain('balance');
      });

      it('lists template columns and outside cells together, including a cell under no header', async () => {
         const partial = [null, null, null, null, null, null, 60, null, 'Total', null, CLIENT];
         const result = await validate({ rows: [row(), partial] });
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('has values in Duration, Notes and cell K7 but no Date, Entity or Category. ');
         expectNoCellValues(result.errors[0]);
      });

      it('does not quote a client name pasted into Duration when Notes is filled', async () => {
         const result = await validate({ rows: [row({ ...identified, duration: CLIENT })] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('column "Duration" at row 6').and.contain('not a recognized number of minutes');
         expectNoCellValues(result.errors[0]);
      });

      it('reports missing Notes ahead of a client name pasted into Duration, without quoting it', async () => {
         const result = await validate({ rows: [row({ ...identified, duration: CLIENT, notes: null })] });
         expect(result.errors).to.deep.equal([
            'Spreadsheet row 6 has values in Date, Entity, Category, Company Name, First Name, Last Name, Duration and Time Range but no Notes. ' +
               'If this row is a total or left over, delete it; otherwise add the notes. (Missing required value in column "Notes" at row 6)'
         ]);
         expectNoCellValues(result.errors[0]);
      });
   });

   describe('blank notes under the enforced description check', () => {
      const refuse = async notes => {
         const validation = await validateUploadedTracker({ db: null, accountID: 1, userID: 16, today: TODAY, allowBlankNotes: true,
            fileBuffer: buildTracker({ rows: [row({ notes })] }) });
         expect(validation.errors).to.deep.equal([]);
         // No note passes the basic checks, so neither the database nor the model is used.
         return checkDescriptions({ db: null, accountId: 1, entries: validation.entries, mode: 'enforce' });
      };

      it('refuses an empty Notes cell with the column-only missing-value guidance', async () => {
         const message =
            'Spreadsheet row 6 has values in Date, Entity, Category, Company Name, Duration and Time Range but no Notes. ' +
            'If this row is a total or left over, delete it; otherwise add the notes. (Missing required value in column "Notes" at row 6)';
         for (const notes of [null, '   ']) {
            const result = await refuse(notes);
            expect(result.errors).to.deep.equal([message]);
            expect(result.lineFeedback).to.have.lengthOf(1);
            expect(result.lineFeedback[0]).to.include({ row: 6, problem: 'vague_description', reason: message });
         }
      });

      it('keeps the description message for a short, nonempty note', async () => {
         const result = await refuse('Called');
         expect(result.errors).to.deep.equal(['Spreadsheet row 6: Describe the task in at least three meaningful words.']);
         expect(result.lineFeedback[0].reason).to.equal('Describe the task in at least three meaningful words.');
      });
   });

   it('rejects a broken Company Name even when a complete personal name is present', async () => {
      const result = await validate({ rows: [row({ company: { t: 'e', f: '#REF!', v: 0x17 }, first: 'Test', last: 'Contact' })] });
      expect(result.errors).to.deep.equal(['Spreadsheet row 6: Company Name contains a broken formula (#REF!) — fix or retype the company name.']);
      expect(result.entries).to.be.empty;
   });

   it('runs basic upload checks locally in warn and enforce modes when AI is disabled', async () => {
      const comprehend = require('../../../src/utils/comprehend');
      const restore = require('../../utils/trackerAiEnv').setTrackerAiEnv('test', 'unit-test', '42');
      let calls = 0;
      comprehend._setClientForTest({ send: async () => { calls++; return {}; } });
      try {
         const { entries } = await validate({ rows: [row(), row({ notes: 'Work' })] });
         for (const mode of ['warn', 'enforce']) {
            const result = await checkDescriptions({ entries, db: null, accountId: 1, mode,
               loadLabels: async () => { calls++; return []; } });
            expect(result.lineFeedback.map(item => item.row)).to.deep.equal([7]);
            expect(result.errors?.length || 0).to.equal(mode === 'enforce' ? 1 : 0);
            expect(result.warnings).to.equal(undefined);
         }
         expect(calls).to.equal(0);
      } finally {
         comprehend._setClientForTest(null);
         restore();
      }
   });

   describe('total-like rows', () => {
      // Columns A-F (Date .. Last Name) blank, then Duration, Time Range, Notes.
      const totalRow = (duration, range = null, notes = null) => [null, null, null, null, null, null, duration, range, notes];
      const entries = () => [row(), row({ date: '2026-04-29', notes: 'Second entry' })];
      const skipped = (rowNumber, columns = 'Duration') => ({ row: rowNumber, message: `Row ${rowNumber} looks like a total (only ${columns} filled) and was not imported.` });
      const expectSkipped = (result, feedback) => {
         expect(result.errors).to.deep.equal([]);
         expect(result.lineFeedback).to.deep.equal(feedback);
         expect(result.entries.map(entry => entry.source_row)).to.deep.equal([6, 7]);
      };

      it('skips a SUM-formula total with a cached value', async () => {
         const opts = { rows: [...entries(), totalRow({ t: 'n', f: 'SUM(G6:G7)', v: 120 })] };
         const sheet = xlsx.read(buildTracker(opts), { type: 'buffer' }).Sheets.Time;
         expect(sheet.G8).to.include({ f: 'SUM(G6:G7)', v: 120 });
         expectSkipped(await validate(opts), [skipped(8)]);
      });

      it('skips a plain-number total after a blank row, keeping the spreadsheet row number', async () => {
         expectSkipped(await validate({ rows: [...entries(), [], totalRow(120)] }), [skipped(9)]);
      });

      it('skips a total whose only value is a formula result in Time Range', async () => {
         const result = await validate({ rows: [...entries(), totalRow(null, { t: 's', f: '"2:00"', v: '2:00' })] });
         expectSkipped(result, [skipped(8, 'Time Range')]);
      });

      it('names both columns when Duration and Time Range are filled', async () => {
         expectSkipped(await validate({ rows: [...entries(), totalRow(120, 2)] }), [skipped(8, 'Duration and Time Range')]);
      });

      it('still rejects typed text with nothing to identify an entry', async () => {
         const result = await validate({ rows: [...entries(), totalRow(null, '8:00-9:00')] });
         expect(result.entries).to.deep.equal([]);
         expect(result.lineFeedback).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('has a value in Time Range but no Date').and.contain('row 8');
      });

      it('still rejects Duration plus Notes without a Date', async () => {
         const result = await validate({ rows: [...entries(), totalRow(120, null, 'Total')] });
         expect(result.entries).to.deep.equal([]);
         expect(result.lineFeedback).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('has values in Duration and Notes but no Date').and.contain('column "Date" at row 8');
      });

      ['Date', 'Entity', 'Category', 'Company Name', 'First Name', 'Last Name'].forEach((header, column) => {
         it(`validates a row with Duration plus ${header} as an entry`, async () => {
            const partial = totalRow(120);
            partial[column] = header === 'Date' ? serial('2026-04-28') : 'x';
            const result = await validate({ rows: [...entries(), partial] });
            expect(result.entries).to.deep.equal([]);
            expect(result.lineFeedback).to.deep.equal([]);
            expect(result.errors).to.have.lengthOf(1);
            expect(result.errors[0]).to.contain('row 8');
         });
      });

      it('reports a skipped total alongside errors on other rows', async () => {
         const result = await validate({ rows: [row({ duration: -5 }), totalRow(120)] });
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.contain('row 6');
         expect(result.lineFeedback).to.deep.equal([skipped(7)]);
      });

      it('rejects a Date formula that evaluates to #REF! instead of dropping the row as a total', async () => {
         const broken = totalRow(120);
         broken[0] = { t: 'e', f: '#REF!', v: 0x17 };
         const opts = { rows: [row(), broken] };
         const sheet = xlsx.read(buildTracker(opts), { type: 'buffer' }).Sheets.Time;
         expect(sheet.A7).to.include({ t: 'e', v: 0x17 });

         const result = await validate(opts);
         expect(result.entries).to.deep.equal([]);
         expect(result.lineFeedback).to.deep.equal([]);
         expect(result.errors).to.deep.equal(['Spreadsheet row 7: Date contains a broken formula (#REF!) — fix or retype the date.']);
      });

      it('rejects a row holding only a Date #REF!, which parses as an empty row', async () => {
         const opts = { rows: [row(), [{ t: 'e', f: '#REF!', v: 0x17 }]] };
         const sheet = xlsx.read(buildTracker(opts), { type: 'buffer' }).Sheets.Time;
         expect(sheet.A7).to.include({ t: 'e', v: 0x17 });
         expect(xlsx.utils.sheet_to_json(sheet, { header: 1 })[6]).to.deep.equal([]);

         for (const allowBlankNotes of [false, true]) {
            const result = await validateUploadedTracker({ db: null, accountID: 1, userID: 16, today: TODAY, allowBlankNotes,
               fileBuffer: buildTracker(opts) });
            expect(result.entries).to.deep.equal([]);
            expect(result.lineFeedback).to.deep.equal([]);
            expect(result.errors).to.deep.equal(['Spreadsheet row 7: Date contains a broken formula (#REF!) — fix or retype the date.']);
         }
      });

      it('rejects a trailing row holding only a #CALC! Date, which SheetJS reads with no value', async () => {
         // SheetJS cannot write #CALC!, so swap it into the saved worksheet XML.
         const zip = xlsx.CFB.read(buildTracker({ rows: [row(), [{ t: 'e', f: 'FILTER(G6,G6<0)', v: 0x17 }]] }), { type: 'buffer' });
         const part = xlsx.CFB.find(zip, '/xl/worksheets/sheet1.xml');
         part.content = Buffer.from(Buffer.from(part.content).toString('utf8').replace('<v>#REF!</v>', '<v>#CALC!</v>'));
         part.size = part.content.length;
         const fileBuffer = xlsx.CFB.write(zip, { type: 'buffer', fileType: 'zip' });
         const sheet = xlsx.read(fileBuffer, { type: 'buffer' }).Sheets.Time;
         expect(sheet.A7).to.include({ t: 'e', w: '#CALC!' });
         expect(sheet.A7.v).to.equal(undefined);

         const result = await validateBuffer(fileBuffer);
         expect(result.entries).to.deep.equal([]);
         expect(result.lineFeedback).to.deep.equal([]);
         expect(result.errors).to.deep.equal(['Spreadsheet row 7: Date contains a broken formula — fix or retype the date.']);
      });

      [
         { header: 'Time Range', column: 7, cell: { t: 'e', f: '#REF!', v: 0x17 }, code: '#REF!' },
         { header: 'Company Name', column: 3, cell: { t: 'e', f: '#VALUE!', v: 0x0f }, code: '#VALUE!' }
      ].forEach(({ header, column, cell, code }) => {
         it(`names a ${code} in ${header} that keeps a Duration total from being skipped`, async () => {
            const broken = totalRow(120);
            broken[column] = cell;
            const result = await validate({ rows: [row(), broken] });
            expect(result.entries).to.deep.equal([]);
            expect(result.lineFeedback).to.deep.equal([]);
            expect(result.errors).to.deep.equal([
               `Spreadsheet row 7: ${header} contains a broken formula (${code}) — fix or retype the ${header.toLowerCase()}.`
            ]);
         });
      });

      it('still skips a row whose only content is an error in the ignored Time Range column', async () => {
         const brokenRange = totalRow(null, { t: 'e', f: '#REF!', v: 0x17 });
         const result = await validate({ rows: [...entries(), brokenRange] });
         expectSkipped(result, []);
      });

      it('keeps the missing-column guidance when only the optional Time Range is broken', async () => {
         const result = await validate({ rows: [row(), row({ date: null, range: { t: 'e', f: '#REF!', v: 0x17 } })] });
         expect(result.errors).to.deep.equal([
            'Spreadsheet row 7 has values in Entity, Category, Company Name, Duration and Notes but no Date. ' +
               'If this row is a total or left over, delete it; otherwise add the date. (Missing required value in column "Date" at row 7)'
         ]);
      });

      it('refuses a tracker that holds only totals, listing every skipped row', async () => {
         const result = await validate({ rows: [totalRow(120), [], totalRow(30)] });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.deep.equal(['Time tracker does not contain any time entry rows.']);
         expect(result.lineFeedback).to.deep.equal([skipped(6), skipped(8)]);
      });
   });

   // C11 (P2): the old collector recursed once per invalid row, re-validating
   // the WHOLE array from scratch each time and growing the call stack by a
   // frame per error — a legal-sized upload with thousands of bad rows in a
   // row exhausted the stack before every error was collected. The new
   // per-row loop is O(n) time and O(1) stack depth, so it must finish AND
   // report every single error regardless of how many rows are invalid.
   describe('a large batch of invalid rows (C11: no stack growth, no truncated errors)', () => {
      it('reports all 5,000 errors, one per row, in one pass', async function () {
         this.timeout(30_000);
         const rows = Array.from({ length: 5000 }, () => row({ duration: -1 }));
         const result = await validate({ rows });
         expect(result.entries).to.deep.equal([]);
         expect(result.errors).to.have.lengthOf(5000);
         // Every reported row number is distinct and in range (6..5005).
         const rowNumbers = result.errors.map(e => Number((e.match(/row (\d+)/) || [])[1]));
         expect(rowNumbers.filter(n => Number.isFinite(n))).to.have.lengthOf(5000);
         expect(new Set(rowNumbers).size).to.equal(5000);
         expect(Math.min(...rowNumbers)).to.equal(6);
         expect(Math.max(...rowNumbers)).to.equal(5005);
      });
   });

   describe('a corrupt / unsupported workbook (C11)', () => {
      it('a corrupt XLSX (unparseable ZIP) -> a clean validation error, not a thrown exception / 500', async () => {
         // Real ZIP local-file-header magic ("PK\x03\x04") followed by garbage —
         // xlsx.read() throws "Unsupported ZIP encryption" on this shape.
         const corrupt = Buffer.concat([Buffer.from('PK\x03\x04'), require('crypto').randomBytes(200)]);
         const result = await validateUploadedTracker({ db: null, accountID: 1, userID: 16, fileBuffer: corrupt, originalFileName: 'corrupt.xlsx', today: TODAY });
         expect(result.entries).to.deep.equal([]);
         expect(result.metadata).to.equal(null);
         expect(result.errors).to.have.lengthOf(1);
         expect(result.errors[0]).to.match(/corrupt or unsupported/i);
      });
   });
});

// C7 (P2): employee resolution must use the validated entry.user_id (the
// tracker OWNER) before any name match — validation's own B1 name lookup is
// scoped to the owner only, so a duplicate display name elsewhere in the
// account roster can never cause the wrong employee's record (and rate) to be
// validated against.
describe('tracker upload validation: employee lookup is scoped to the OWNER (C7)', () => {
   let originalGetActive;
   const duplicateNamedRoster = [
      { user_id: 90011, display_name: 'Alex Jones', email: 'alex.90011@example.com' },
      { user_id: 90012, display_name: 'Alex Jones', email: 'alex.90012@example.com' }
   ];
   before(() => {
      originalGetActive = accountUserService.getActiveAccountUsers;
      accountUserService.getActiveAccountUsers = async () => duplicateNamedRoster;
   });
   after(() => {
      accountUserService.getActiveAccountUsers = originalGetActive;
   });

   const validateAsOwner = (ownerUserID, opts = {}) =>
      validateUploadedTracker({ db: null, accountID: 1, userID: ownerUserID, fileBuffer: buildTracker({ employee: 'Alex Jones', ...opts }), originalFileName: 'tracker.xlsx', today: TODAY });

   it("resolves to OWNER 90012's record — not whichever 'Alex Jones' the full roster lists first/last", async () => {
      const result = await validateAsOwner(90012);
      expect(result.errors).to.deep.equal([]);
      expect(result.metadata.userId).to.equal(90012);
      expect(result.entries.every(e => e.user_id === 90012)).to.equal(true);
   });

   it("the OTHER owner id resolves to the OTHER record (proves it is not just always picking one)", async () => {
      const result = await validateAsOwner(90011);
      expect(result.errors).to.deep.equal([]);
      expect(result.metadata.userId).to.equal(90011);
   });

   it('an owner id outside the roster is refused (B1 no longer resolves against the whole account)', async () => {
      const result = await validateAsOwner(999999);
      expect(result.entries).to.deep.equal([]);
      expect(result.errors.join(' ')).to.match(/not valid or not found/);
   });
});

describe('parseDurationMinutes', () => {
   const ok = [[90, 90], ['90', 90], ['90m', 90], ['90 min', 90], ['90 minutes', 90], ['1.5h', 90], ['1.5 hrs', 90], ['2 hours', 120], ['1h30m', 90], ['1 hr 30 min', 90], ['0.25h', 15], ['1.33h', 80]];
   ok.forEach(([input, expected]) => {
      it(`${JSON.stringify(input)} -> ${expected}`, () => {
         expect(parseDurationMinutes(input)).to.equal(expected);
      });
   });

   it('tolerates floating-point noise from formula-computed minutes', () => {
      expect(parseDurationMinutes(89.99999999)).to.equal(90);
   });

   ['-46', -46, 0, '0m', '-1.5h', 7.5, '7.5m', '1:30', 0.0625, 'abc', '1,020', 1441, '25h', NaN, '', null].forEach(input => {
      it(`rejects ${typeof input === 'number' ? String(input) : JSON.stringify(input)}`, () => {
         expect(() => parseDurationMinutes(input)).to.throw();
      });
   });
});

describe('non-work detection', () => {
   const cases = [
      [{ category: 'Vacation Day', notes: 'vacation 8 hours (approved by Jim)' }, 'category:vacation'],
      [{ category: 'Sick Day' }, 'category:sick'],
      [{ category: 'PTO' }, 'category:pto'],
      [{ category: 'Out of Office' }, 'category:out of office'],
      [{ entity: 'Holiday' }, 'entity:holiday'],
      [{ category: 'Administrative', notes: 'Out of office - walmart run' }, 'notes:out of office'],
      [{ category: 'Teleconference', notes: 'Yvonne email process discuss her vacation' }, null],
      [{ category: 'Administrative', notes: 'generated x3 Holiday observance notice' }, null],
      [{ category: 'Administrative', notes: 'Holiday pay reconciliation for client' }, null],
      [{ category: 'Client Meeting', notes: 'Lunch meeting with client re: 2025 return' }, null],
      [{ category: 'Tax Return Preparation', notes: 'client responded mike is on vacation until Monday' }, null],
      [{ category: 'Personal Tax Return' }, null],
      [{ category: 'Staff Meeting', notes: 'Lunch' }, 'notes:lunch'],
      // 'Doctor Appointment' is in the real template's Categories sheet (DEFECT fix).
      [{ category: 'Doctor Appointment' }, 'category:doctor'],
      [{ category: 'Doctor Appointment', notes: 'annual physical' }, 'category:doctor'],
      [{ category: 'Administrative', notes: 'Doctor appointment this morning' }, 'notes:doctor appointment'],
      [{ category: 'Tax Return Preparation', notes: 'Doctor requested an updated depreciation schedule for the medical practice' }, null]
   ];
   cases.forEach(([entry, expected]) => {
      it(`${JSON.stringify(entry)} -> ${expected}`, () => {
         expect(detectNonWorkReason(entry)).to.equal(expected);
      });
   });

   it('isLunchBreakCategory only matches a lunch label', () => {
      expect(isLunchBreakCategory(' Lunch ')).to.equal(true);
      expect(isLunchBreakCategory('Lunch Break')).to.equal(true);
      expect(isLunchBreakCategory('Lunch and Learn')).to.equal(false);
      expect(isLunchBreakCategory(null)).to.equal(false);
   });
});
