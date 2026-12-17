const { renderTableSection } = require('./pdfLayoutHelpers');

// Printed rows only: one row per job description, and no 0.00 rows. Amounts are
// summed in cents, so the printed rows still add up to Total New Charges. The
// merged row keeps the newest job code. Calculations and records are untouched.
const printedJobRows = records => {
   const byDescription = new Map();
   for (const row of records) {
      const key = String(row.jobDescription).trim();
      const merged = byDescription.get(key) || { jobDescription: key, jobID: null, cents: 0 };
      merged.cents += Math.round(Number(row.jobTotal) * 100);
      if (row.jobID != null && (merged.jobID == null || Number(row.jobID) > Number(merged.jobID))) merged.jobID = row.jobID;
      byDescription.set(key, merged);
   }
   return [...byDescription.values()]
      .filter(row => row.cents !== 0)
      .map(({ cents, ...row }) => ({ ...row, jobTotal: cents / 100 }));
};

const createChargesSection = (doc, invoiceDetails, preferenceSettings) => {
   const { transactions } = invoiceDetails;
   const { leftMargin, rightMargin, pageWidth } = preferenceSettings;
   const right = pageWidth - rightMargin;
   const amountX = right - 100;

   renderTableSection(doc, invoiceDetails, preferenceSettings, {
      title: 'Professional Services',
      columns: [
         { header: 'Job', x: leftMargin + 10, width: 110, cell: row => `${row.jobID ?? ''}` },
         { header: 'Job Description', x: 200, width: amountX - 200 - 12, cell: row => `${row.jobDescription}` },
         { header: 'Charge', x: amountX, width: 100, align: 'right', cell: row => Number(row.jobTotal).toFixed(2) }
      ],
      rows: printedJobRows(transactions.transactionRecords),
      subtotalLines: [`Total New Charges: ${Number(transactions.transactionsTotal).toFixed(2)}`],
      describeRow: row => `job ${row.jobID ?? ''}`
   });
};

module.exports = { createChargesSection, printedJobRows };
