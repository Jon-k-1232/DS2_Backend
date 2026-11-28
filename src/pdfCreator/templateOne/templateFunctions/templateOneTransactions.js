const { renderTableSection } = require('./pdfLayoutHelpers');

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
      rows: transactions.transactionRecords,
      subtotalLines: [`Total New Charges: ${Number(transactions.transactionsTotal).toFixed(2)}`],
      describeRow: row => `job ${row.jobID ?? ''}`
   });

   if (invoiceDetails.lateEntries?.length) renderTableSection(doc, invoiceDetails, preferenceSettings, {
      title: 'Late entries (dated before the previous statement)',
      columns: [
         { header: 'Work date', x: leftMargin + 10, width: 110, cell: row => row.date },
         { header: 'Description', x: 200, width: amountX - 212, cell: row => row.description },
         { header: 'Charge', x: amountX, width: 100, align: 'right', cell: row => Number(row.amount).toFixed(2) }
      ],
      rows: invoiceDetails.lateEntries,
      subtotalLines: ['Included in Total New Charges above.'],
      describeRow: row => 'late entry dated ' + row.date
   });
};

module.exports = { createChargesSection };
