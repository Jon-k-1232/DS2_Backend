const xlsx = require('xlsx');
const { trimSheetRange } = require('./trimSheetRange');
const accountUserService = require('../endpoints/user/user-service');
const validateNameBlock = require('../endpoints/timesheets/timesheetProcessingLogic/validations/validateNameBlock');
const validateTimeBlock = require('../endpoints/timesheets/timesheetProcessingLogic/validations/validateTimeBlock');
const { describeHeaderProblems, resolveNamedColumns } = require('../endpoints/timesheets/timesheetProcessingLogic/validations/csvHeaderPropertyConfig');
const { cellToString } = require('../endpoints/timesheets/timesheetProcessingLogic/validations/validateField');

const isRowBlank = row => !Array.isArray(row) || row.every(cell => cell == null || (typeof cell === 'string' && cell.trim() === ''));

// A value in any of these makes the row a time entry, to be validated as one.
const ENTRY_HEADERS = new Set(['Date', 'Entity', 'Category', 'Company Name', 'First Name', 'Last Name', 'Notes']);
const TOTAL_HEADERS = new Set(['Duration', 'Time Range']);

// Excel's numeric error values. The code shown to the uploader comes from this
// table, never from the cell's text, which a file can set to anything.
const EXCEL_ERROR_CODES = new Map([
   [0x00, '#NULL!'], [0x07, '#DIV/0!'], [0x0f, '#VALUE!'], [0x17, '#REF!'],
   [0x1d, '#NAME?'], [0x24, '#NUM!'], [0x2a, '#N/A'], [0x2b, '#GETTING_DATA']
]);

// Reads the sheet's own cells for what the parsed rows hide (formulas) or drop
// (Excel errors such as #REF!, which would make a broken cell look blank).
//   findBrokenCells(index): the data row's error cells in template columns.
//   findTotalColumns(row, index): for a total-like data row, the names of its
//     filled Duration / Time Range columns, and null for any other row. A row is
//     total-like when every ENTRY_HEADERS cell reads as blank and Duration or
//     Time Range holds a number or a formula result (typed text alone does not
//     count). Error cells read as blank here; the caller refuses a total-like
//     row that has any.
const buildSheetRowReader = (sheet, originalHeaders) => {
   const columns = resolveNamedColumns(originalHeaders);
   const entryColumns = columns.filter(({ header }) => ENTRY_HEADERS.has(header));
   const totalColumns = columns.filter(({ header }) => TOTAL_HEADERS.has(header));
   const { s: origin } = xlsx.utils.decode_range(sheet['!ref']);
   // Data rows start 5 rows below the top of the range (after the header).
   const cellAt = (index, column) => sheet[xlsx.utils.encode_cell({ r: origin.r + 5 + index, c: origin.c + column.index })];

   const findBrokenCells = index => columns
      .filter(column => cellAt(index, column)?.t === 'e')
      .map(column => ({ header: column.header, code: EXCEL_ERROR_CODES.get(cellAt(index, column).v) }));

   const findTotalColumns = (row, index) => {
      if (entryColumns.some(column => cellToString(row[column.index]) !== '')) return null;
      const filled = totalColumns.filter(column => cellToString(row[column.index]) !== '');
      const isTotal = filled.some(column => typeof row[column.index] === 'number' || !!cellAt(index, column)?.f);
      return isTotal ? filled.map(({ header }) => header) : null;
   };

   return { findBrokenCells, findTotalColumns };
};

// Validate every data row, collecting one error per bad row, in a single
// forward pass — one call to validateTimeBlock per non-blank or broken row, numbered via
// `firstRow` exactly as it would be validated in place within the full sheet.
// (Previously: on a row error the offending row was blanked and the WHOLE
// array re-validated recursively. That re-validated every earlier row again
// on every new error — O(n^2) — and grew the call stack by one frame per
// invalid row, so a large tracker with thousands of bad rows in a row
// exhausted the stack ("Maximum call stack size exceeded") before every error
// was collected. A flat loop is O(n) time and O(1) stack depth regardless of
// how many rows are invalid.)
const gatherTimeBlockValidation = (rows, originalHeaders, metadata, { findTotalColumns, findBrokenCells, onSkippedTotal, ...options }) => {
   const entries = [];
   const errors = [];
   // Rows that are neither blank nor a total.
   let entryRowCount = 0;
   rows.forEach((row, index) => {
      // Read before the blank check: a row holding only errors parses as empty.
      const brokenCells = findBrokenCells(index);
      if (isRowBlank(row) && !validateTimeBlock.hasBrokenEntryCell(brokenCells)) return;
      const totalColumns = findTotalColumns(row, index);
      if (totalColumns && !brokenCells.length) {
         onSkippedTotal({ row: index + 6, message: `Row ${index + 6} looks like a total (only ${totalColumns.join(' and ')} filled) and was not imported.` });
         return;
      }
      entryRowCount += 1;
      try {
         entries.push(...validateTimeBlock([row], originalHeaders, metadata, { ...options, firstRow: index + 6, brokenCells, isTotalLike: !!totalColumns }));
      } catch (error) {
         errors.push(error.message);
      }
   });
   return { entries, errors, entryRowCount };
};

const buildEmployeeLookup = employeeList =>
   Object.fromEntries(
      (employeeList || []).map(employee => [employee.display_name, employee]).filter(([name]) => !!name)
   );

/**
 * Parse + validate an uploaded tracker workbook.
 * @param {{ db, accountID, userID, fileBuffer: Buffer, originalFileName?: string, today?: Date }} args
 *   `today` bounds entry dates (defaults to now; injectable for tests).
 * @returns {Promise<{ errors: string[], metadata: object|null, entries: object[] }>}
 */
const validateUploadedTracker = async ({ db, accountID, userID, fileBuffer, originalFileName, allowBlankNotes = false, today = new Date() }) => {
   if (!fileBuffer || !Buffer.isBuffer(fileBuffer) || !fileBuffer.length) {
      return {
         errors: ['The uploaded file is empty or unreadable.'],
         metadata: null,
         entries: []
      };
   }

   let workbook;
   try {
      workbook = xlsx.read(fileBuffer, { type: 'buffer' });
   } catch (parseError) {
      return {
         errors: ['The uploaded workbook is corrupt or unsupported. Please re-save it as XLSX/XLS and try again.'],
         metadata: null,
         entries: []
      };
   }
   const sheetName = workbook.SheetNames?.[0];

   if (!sheetName) {
      return {
         errors: ['The uploaded file does not contain any worksheets.'],
         metadata: null,
         entries: []
      };
   }

   const sheet = workbook.Sheets[sheetName];
   trimSheetRange(sheet);
   const rows = xlsx.utils.sheet_to_json(sheet, { header: 1 }) || [];

   if (!rows.length) {
      return {
         errors: ['The uploaded file does not contain any data.'],
         metadata: null,
         entries: []
      };
   }

   const employeeList = await accountUserService.getActiveAccountUsers(db, accountID);
   // Scope the B1 name->record lookup to the tracker's OWNER (the validated
   // :userID/ownerUserID the upload is being saved under) rather than the
   // whole account's active roster. Two employees can share a display name
   // ("Alex Jones" hired twice at different rates); buildEmployeeLookup keys
   // by display_name and the LAST equal-named entry silently wins, which used
   // to let a tracker validate against — and later be priced from — the WRONG
   // "Alex Jones" record whenever the wrong one happened to sort later.
   // Filtering to just the intended owner makes the match (and therefore
   // metadata.userId, and every entry's user_id) unambiguous by construction.
   const employeeLookup = buildEmployeeLookup((employeeList || []).filter(employee => Number(employee.user_id) === Number(userID)));

   const validationErrors = [];
   const lineFeedback = [];
   let metadata = null;

   try {
      metadata = validateNameBlock(rows.slice(0, 3), employeeLookup);
   } catch (nameError) {
      validationErrors.push(nameError.message);
   }

   if (metadata && Number(metadata.userId) !== Number(userID)) {
      validationErrors.push('Uploaded tracker belongs to a different user. Users can only submit their own trackers.');
   }

   const timeBlockRows = rows.slice(4);
   const originalHeaders = timeBlockRows[0] || [];
   const timeEntryRows = timeBlockRows.slice(1);

   const headerErrors = originalHeaders.some(Boolean)
      ? describeHeaderProblems(originalHeaders) : ['Time tracker is missing the time entry header row.'];
   validationErrors.push(...headerErrors);

   let entries = [];
   if (!headerErrors.length) {
      const { entries: timeEntries, errors, entryRowCount } = gatherTimeBlockValidation(timeEntryRows, originalHeaders, metadata, {
         today, allowBlankNotes,
         firstColumn: xlsx.utils.decode_range(sheet['!ref']).s.c,
         ...buildSheetRowReader(sheet, originalHeaders),
         // Feedback only: a skipped total row never fails the upload.
         onSkippedTotal(feedback) {
            lineFeedback.push(feedback);
         },
         onNonWork(feedback) {
            lineFeedback.push(feedback);
            validationErrors.push(`Spreadsheet row ${feedback.row}: ${feedback.message}`);
         }
      });
      if (!entryRowCount) {
         validationErrors.push('Time tracker does not contain any time entry rows.');
      } else if (errors.length) {
         validationErrors.push(...errors);
      } else if (!validationErrors.length) {
         entries = timeEntries.map(entry => ({
            ...entry,
            time_tracker_start_date: metadata.startDate,
            time_tracker_end_date: metadata.endDate,
            timesheet_name: originalFileName || '',
            user_id: metadata.userId
         }));
      }
   }

   return {
      errors: [...new Set(validationErrors)],
      lineFeedback,
      metadata,
      entries
   };
};

module.exports = { validateUploadedTracker };
