const dayjs = require('dayjs');
const xlsx = require('xlsx');
const customParseFormat = require('dayjs/plugin/customParseFormat');
const { validateField, cellToString } = require('./validateField');
const { validateNameFields } = require('./validateNameFields');
const { HEADER_CONFIG, resolveHeaderColumns, resolveNamedColumns, describeHeaderProblems } = require('./csvHeaderPropertyConfig');
const { detectNonWorkReason, isLunchBreakCategory, uploadNonWorkPhrase } = require('../../../../timeTrackerValidation/nonWorkEntries');

dayjs.extend(customParseFormat);

// Entries may start this many days before the tracker's Start Date (late
// stragglers from the previous period) but never after its End Date or today.
const ENTRY_DATE_LOOKBACK_DAYS = Number(process.env.TRACKER_ENTRY_LOOKBACK_DAYS || 7);
const META_DATE_FORMATS = ['MM-DD-YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD'];
const NAME_HEADERS = new Set(['Company Name', 'First Name', 'Last Name']);

const _parseStrictDate = value => {
   if (!value) return null;
   if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : dayjs(value).startOf('day');
   const parsed = dayjs(String(value).trim(), META_DATE_FORMATS, true);
   return parsed.isValid() ? parsed.startOf('day') : null;
};

/**
 * Allowed entry-date range for a tracker: [start - LOOKBACK, min(end, today)].
 * Returns null when the tracker window itself is unknown (the name-block
 * validator reports that separately).
 */
const computeEntryDateWindow = (metadata = {}, today = new Date()) => {
   const start = _parseStrictDate(metadata && metadata.startDate);
   const end = _parseStrictDate(metadata && metadata.endDate);
   if (!start || !end) return null;
   const todayDay = dayjs(today).startOf('day');
   const earliest = start.subtract(ENTRY_DATE_LOOKBACK_DAYS, 'day');
   const latest = end.isBefore(todayDay) ? end : todayDay;
   return { earliest, latest };
};

const _isBlankRow = row => !Array.isArray(row) || row.every(cell => cell === null || cell === undefined || cell.toString().trim() === '');

// Excel error cells parse as blank, so a row that looks empty may be a broken
// entry. An error in the ignored Time Range column alone does not make one.
const hasBrokenEntryCell = brokenCells => brokenCells.some(({ header }) => header !== 'Time Range');

const _joinNames = (names, conjunction) =>
   names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${conjunction} ${names[names.length - 1]}`;

/**
 * Message for a row that lacks required values: what it has, what it lacks and
 * what to do. Filled cells are named by template column, or by cell coordinate
 * (J22) outside those columns — never by cell value or custom header text,
 * which can hold client names and end up in logs. The closing parenthetical
 * names the first missing column and the row.
 */
const _describeMissingValues = ({ row, rowIndex, namedColumns, firstColumn, missing }) => {
   const names = new Map(namedColumns.map(({ index, header }) => [index, header]));
   const filled = [];
   // In sheet order; forEach skips the holes of a sparse row.
   row.forEach((cell, index) => {
      if (cellToString(cell) === '') return;
      filled.push(names.get(index) || `cell ${xlsx.utils.encode_col(firstColumn + index)}${rowIndex}`);
   });
   return (
      `Spreadsheet row ${rowIndex} has ${filled.length === 1 ? 'a value' : 'values'} in ${_joinNames(filled, 'and')} ` +
      `but no ${_joinNames(missing, 'or')}. ` +
      `If this row is a total or left over, delete it; otherwise add the ${_joinNames(missing.map(header => header.toLowerCase()), 'and')}. ` +
      `(Missing required value in column "${missing[0]}" at row ${rowIndex})`
   );
};

/**
 * Message for a row refused because of Excel error cells, which parse as blank.
 * It carries only template column names and Excel's own error codes.
 * @param {number} rowIndex
 * @param {Array<{header:string, code?:string}>} brokenCells
 */
const _describeBrokenFormulas = (rowIndex, brokenCells) => {
   const problems = brokenCells.map(({ header, code }) => `${header} contains a broken formula${code ? ` (${code})` : ''}`);
   const columns = brokenCells.map(({ header }) => header.toLowerCase());
   return `Spreadsheet row ${rowIndex}: ${_joinNames(problems, 'and')} — fix or retype the ${_joinNames(columns, 'and')}.`;
};

/**
 * Validate the time block (Rows 5 and onward)
 * @param {Array[]} rows - Data rows below the header (sheet line 6 onward)
 * @param {string[]} originalHeaders - Raw header cells (sheet line 5)
 * @param {Object} metadata - Metadata from the name block validation
 * @param {{ today?: Date, firstRow?: number, firstColumn?: number, brokenCells?: Array<{header:string, code?:string}>, isTotalLike?: boolean }} [options]
 *   `brokenCells` lists the Excel error cells of the single row being validated;
 *   if that row is refused because of them, the error names those columns. A row
 *   with no values is still refused when a column other than Time Range is broken.
 *   `isTotalLike` marks a row that would be skipped as a total if not for its
 *   error cells, so every one of them explains the refusal.
 *   `firstRow` is the spreadsheet line number of `rows[0]` (default 6, the first
 *   data row below the header) — callers validating a single extracted row in
 *   isolation (validateUploadedTracker.gatherTimeBlockValidation) pass the
 *   row's real position so error messages still name the correct sheet line.
 *   `firstColumn` is the zero-based sheet column of each row's first cell
 *   (default 0, column A), used to name cells outside the template columns.
 * @returns {Object[]} - Array of validated entries. Each carries `source_row`
 *   (spreadsheet line number) and `non_work_reason` (null for client work);
 *   with `allowBlankNotes`, a blank-note entry also carries
 *   `blank_notes_message`. None of these is a DB column.
 * @throws {Error} - If validation fails (message names the row)
 */
const validateTimeBlock = (rows, originalHeaders, metadata, { today = new Date(), firstRow = 6, firstColumn = 0, brokenCells = [], isTotalLike = false, onNonWork, allowBlankNotes = false } = {}) => {
   const { employeeName } = metadata || {};

   const headerProblems = describeHeaderProblems(originalHeaders);
   if (headerProblems.length) {
      throw new Error(headerProblems.join(' '));
   }
   const { columns } = resolveHeaderColumns(originalHeaders);
   const indexes = Object.fromEntries(columns.map(({ header, index }) => [header, index]));
   const namedColumns = resolveNamedColumns(originalHeaders);
   const window = computeEntryDateWindow(metadata, today);
   const describeRow = (row, rowIndex, missing) => _describeMissingValues({ row, rowIndex, namedColumns, firstColumn, missing });
   const findMissing = row => {
      const missing = columns
         .filter(({ header, index }) => !HEADER_CONFIG[header].allowEmpty && cellToString(row[index]) === '')
         .map(({ header }) => header);
      // With allowBlankNotes, blank Notes alone is left to the description check,
      // which runs after duplicates are skipped. A row that fails anyway lists it.
      return allowBlankNotes && missing.every(header => header === 'Notes') ? [] : missing;
   };

   return rows
      .map((row, index) => {
         const rowIndex = index + firstRow;

         const isBlank = _isBlankRow(row);
         if (isBlank && !hasBrokenEntryCell(brokenCells)) return null;

         if (onNonWork) {
            const phrase = uploadNonWorkPhrase({ category: row[indexes.Category], entity: row[indexes.Entity], notes: row[indexes.Notes] });
            if (phrase) {
               // Only a parsed date is returned: an unreadable cell can hold a client name.
               let date = null;
               try { date = validateField('Date', row[indexes.Date], rowIndex); } catch { /* The date stays null. */ }
               onNonWork({ row: rowIndex, date, phrase, problem: 'non_work',
                  message: 'Remove personal time (PTO, lunch, appointments, errands) from your tracker; it is not work.' });
               return null;
            }
         } else if (isLunchBreakCategory(row[indexes.Category])) {
            return null;
         }

         // Missing values come first, so a bad value elsewhere on the row never
         // hides what the row still needs.
         const missing = findMissing(row);
         if (missing.length) {
            // A broken cell explains the refusal if its column is missing, if the
            // row holds no values to describe, or if it alone kept the row from
            // being skipped as a total. On any other row, an error elsewhere must
            // not replace the guidance about what the row lacks.
            const blocking = isBlank || isTotalLike ? brokenCells : brokenCells.filter(({ header }) => missing.includes(header));
            throw new Error(blocking.length ? _describeBrokenFormulas(rowIndex, blocking) : describeRow(row, rowIndex, missing));
         }

         // A broken business name must never turn a company entry into personal work.
         const brokenCompany = brokenCells.filter(({ header }) => header === 'Company Name');
         if (brokenCompany.length) throw new Error(_describeBrokenFormulas(rowIndex, brokenCompany));

         const entry = { employee_name: employeeName };

         columns.forEach(({ index: colIndex, header }) => {
            try {
               entry[HEADER_CONFIG[header].snakeCase] = allowBlankNotes && header === 'Notes'
                  ? cellToString(row[colIndex]) : validateField(header, row[colIndex], rowIndex);
            } catch (error) {
               // Parser messages reach the uploader, so they must never quote the cell.
               throw new Error(`Error validating column "${header}" at row ${rowIndex}: ${error.message}`);
            }
         });

         try {
            validateNameFields(entry, rowIndex);
         } catch (error) {
            const brokenNames = brokenCells.filter(({ header }) => NAME_HEADERS.has(header));
            throw brokenNames.length ? new Error(_describeBrokenFormulas(rowIndex, brokenNames)) : error;
         }

         if (window && entry.date) {
            const entryDate = dayjs(entry.date, 'MM/DD/YYYY', true);
            if (!entryDate.isValid() || entryDate.isBefore(window.earliest) || entryDate.isAfter(window.latest)) {
               throw new Error(
                  `Date "${entry.date}" at row ${rowIndex} is outside the allowed range ${window.earliest.format('MM/DD/YYYY')} to ${window.latest.format('MM/DD/YYYY')}. ` +
                     `Entries may be dated up to ${ENTRY_DATE_LOOKBACK_DAYS} days before the tracker Start Date (B2), and never after the End Date (B3) or today.`
               );
            }
         }

         // A blank note allowed through here is refused later by the description
         // check, which uses this column-only guidance.
         if (allowBlankNotes && entry.notes === '') {
            const brokenNotes = brokenCells.filter(({ header }) => header === 'Notes');
            entry.blank_notes_message = brokenNotes.length
               ? _describeBrokenFormulas(rowIndex, brokenNotes) : describeRow(row, rowIndex, ['Notes']);
         }

         entry.source_row = rowIndex;
         entry.non_work_reason = onNonWork ? null : detectNonWorkReason(entry);
         return entry;
      })
      .filter(entry => entry !== null);
};

module.exports = validateTimeBlock;
module.exports.computeEntryDateWindow = computeEntryDateWindow;
module.exports.hasBrokenEntryCell = hasBrokenEntryCell;
module.exports.ENTRY_DATE_LOOKBACK_DAYS = ENTRY_DATE_LOOKBACK_DAYS;
