const { CONTINUATION_GAP, startContinuationPage } = require('./pdfLayoutHelpers');
const { notesHeight } = require('./templateOneNotes');

const createTotalsSection = (doc, invoiceDetails, preferenceSettings) => {
   const { retainerAppliedToInvoice, remainingRetainer, invoiceTotal, preRetainerInvoiceTotal, retainers } = invoiceDetails;
   const { normalFont, boldFont, lineHeight, leftMargin, rightMargin, pageWidth } = preferenceSettings;
   const right = pageWidth - rightMargin;
   const bottom = doc.page.height - doc.page.margins.bottom;

   // Show the retainer summary when a retainer balance exists OR a retainer was
   // drawn this period (an exhausted retainer no longer lists a record).
   const showRetainerSummary = retainers.retainerRecords.length > 0 || Number(retainerAppliedToInvoice) !== 0;

   // 3 retainer lines + rule, or nothing, then the Balance Due line.
   // Receipt credit applied comes off after the retainer (Balance Due is net of
   // both), so the summary prints it as its own line to keep the lines above the
   // rule adding up to Balance Due.
   const creditApplied = Number(invoiceDetails.heldCreditApplied || 0);
   const hasCredit = creditApplied !== 0;
   const showCreditLine = showRetainerSummary && hasCredit;
   const summaryLines = showCreditLine ? 4 : 3;
   const blockHeight = lineHeight * ((showRetainerSummary ? summaryLines + 1.5 : 2) + (hasCredit ? 3 : 0));
   const withNotes = blockHeight + notesHeight(doc, invoiceDetails, preferenceSettings);
   const fitsOnFreshPage = preferenceSettings.topMargin + CONTINUATION_GAP + withNotes <= bottom;

   let y = preferenceSettings.endOfGroupingHeight + 25;

   // Keep the whole totals block together: never split the retainer summary
   // from the Balance Due line below it, and never let either get stranded
   // mid-page. If it doesn't fit where the previous section left off, the
   // entire block moves to a fresh page.
   if (y + (fitsOnFreshPage ? withNotes : blockHeight) > bottom) y = startContinuationPage(doc, invoiceDetails, preferenceSettings);
   if(hasCredit){
      doc.font(normalFont).fontSize(12)
       .text(`Receipt credit available: ${Number(invoiceDetails.heldCreditAvailable).toFixed(2)}`,leftMargin,y,{width:right-leftMargin,align:'right'})
       .text(`Receipt credit applied this statement: ${Number(invoiceDetails.heldCreditApplied).toFixed(2)}`,leftMargin,y+lineHeight,{width:right-leftMargin,align:'right'})
       .text(`Receipt credit remaining: ${(invoiceDetails.heldCreditAvailable-invoiceDetails.heldCreditApplied).toFixed(2)}`,leftMargin,y+lineHeight*2,{width:right-leftMargin,align:'right'});
      y+=lineHeight*3;
   }

   if (showRetainerSummary) {
      doc.font(normalFont)
         .fontSize(12)
         .text(`Invoice Total Before Retainer/ Pre-Payment: ${preRetainerInvoiceTotal.toFixed(2)}`, leftMargin, y, { width: right - leftMargin, align: 'right' })
         .text(`Retainer/ Pre-Payment Applied to Invoice: ${retainerAppliedToInvoice.toFixed(2)}`, leftMargin, y + lineHeight, { width: right - leftMargin, align: 'right' });
      if (showCreditLine) {
         doc.text(`Receipt Credit Applied to Invoice: ${(-creditApplied).toFixed(2)}`, leftMargin, y + lineHeight * 2, { width: right - leftMargin, align: 'right' });
      }
      doc.text(`Remaining Retainer/ Pre-Payment: ${remainingRetainer.toFixed(2)}`, leftMargin, y + lineHeight * (summaryLines - 1), { width: right - leftMargin, align: 'right' });

      doc.lineCap('butt')
         .lineWidth(1)
         .moveTo(475, y + lineHeight * summaryLines)
         .lineTo(770, y + lineHeight * summaryLines)
         .stroke();
   }

   doc.font(boldFont)
      .fontSize(14)
      .text(Number(invoiceTotal) < 0 ? `Credit balance: ${invoiceTotal.toFixed(2)} — No payment due` : `Balance Due: ${invoiceTotal.toFixed(2)}`, leftMargin, showRetainerSummary ? y + lineHeight * (summaryLines + 0.5) : y + lineHeight, { width: right - leftMargin, align: 'right' });

   // Next section (Notes) starts below the Balance Due line, whichever layout printed.
   preferenceSettings.endOfGroupingHeight = showRetainerSummary ? y + lineHeight * (summaryLines + 1.5) : y + lineHeight * 2;
};

module.exports = { createTotalsSection };
