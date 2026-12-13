const path = require('path');
const { expect } = require('chai');
const XLSX = require('xlsx');
const templateBuilder = require('../../src/endpoints/timeTracking/template-builder');
const { listObjects } = require('../../src/utils/s3');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function latestTemplateKey(root) {
   const versions = (await listObjects(`${root}/`)).filter(o => o.Key && !o.Key.endsWith('/') && /^timetracker_/i.test(path.basename(o.Key)));
   expect(versions, 'stored tracker templates').not.to.be.empty;
   versions.sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));
   return versions[0].Key;
}

function expectBlankTemplate(res, fileName) {
   expect(res.status).to.equal(200);
   expect(res.headers['x-tracker-filename']).to.equal(fileName);
   expect(res.headers['content-disposition']).to.equal(`attachment; filename="${fileName}"`);
   expect(res.headers['content-type'].split(';')[0]).to.equal(XLSX_MIME);
   for (const header of ['x-tracker-customers', 'x-tracker-employees', 'x-tracker-categories']) {
      expect(res.headers[header], header).to.match(/^\d+$/);
   }
   expect(res.body.subarray(0, 2).toString()).to.equal('PK');
   templateBuilder.assertBlankTemplate(res.body);
   const workbook = XLSX.read(res.body, { type: 'buffer' });
   expect(workbook.SheetNames[0], 'the upload validator reads the FIRST sheet').to.equal('Time');
   expect(workbook.SheetNames).to.include.members(['Time', 'Employee Names', 'Instructions', 'Categories', 'Entity']);
   return workbook;
}

module.exports = { XLSX_MIME, latestTemplateKey, expectBlankTemplate };
