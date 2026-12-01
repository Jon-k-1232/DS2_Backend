const JSZip = require('jszip');

// Change only the saved dimension. Writing a worksheet with an altered !ref
// would omit real cells outside that range or enumerate a million empty rows.
module.exports = async function withTrackerRange(buffer, range) {
   const zip = await JSZip.loadAsync(buffer);
   const path = 'xl/worksheets/sheet1.xml';
   const xml = await zip.file(path).async('string');
   const dimension = /<dimension ref="[^"]+"\s*\/>/;
   if (!dimension.test(xml)) throw new Error('Tracker fixture has no worksheet dimension');
   zip.file(path, xml.replace(dimension, `<dimension ref="${range}"/>`));
   return zip.generateAsync({ type: 'nodebuffer' });
};
