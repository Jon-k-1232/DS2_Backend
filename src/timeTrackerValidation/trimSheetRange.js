const { utils } = require('xlsx');

// SheetJS uses !ref to enumerate a rectangle. Excel can extend that rectangle
// to the last possible row even when only a few sparse cell records have data.
// The range only ever shrinks: the recorded start is kept, and cells stored
// outside the recorded range stay unread and do not count toward the new end.
// Error cells always count: SheetJS gives an error it does not know (such as
// #CALC!) no value, and dropping it would hide a broken row.
const trimSheetRange = sheet => {
   if (!sheet?.['!ref']) return;
   const { s: start, e: limit } = utils.decode_range(sheet['!ref']);
   const end = { ...start };
   for (const key of Object.keys(sheet)) {
      if (key.startsWith('!')) continue;
      const { t: type, v: value } = sheet[key] || {};
      if (type !== 'e' && (value == null || (typeof value === 'string' && value.trim() === ''))) continue;
      const { r, c } = utils.decode_cell(key);
      if (r < start.r || r > limit.r || c < start.c || c > limit.c) continue;
      end.r = Math.max(end.r, r);
      end.c = Math.max(end.c, c);
   }
   sheet['!ref'] = utils.encode_range(start, end);
};

module.exports = { trimSheetRange };
