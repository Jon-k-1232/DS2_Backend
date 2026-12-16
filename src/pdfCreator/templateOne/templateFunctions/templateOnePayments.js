const dayjs = require('dayjs');
const { renderTableSection } = require('./pdfLayoutHelpers');
const { label: methodLabel } = require('../../../endpoints/payments/payment-methods');

const paymentRows = ({ payments, receiptSummary = [], paymentDisplay = {}, heldCreditAvailable, heldReceiptId }) => {
   const rows = payments.paymentRecords.map(payment => {
      if (payment.form_of_payment !== 'Receipt application') return payment;

      let receipt = paymentDisplay[payment.payment_id];
      if (!receipt) {
         // Older approval copies lack the posting link. Never guess between
         // receipts with the same date and reference.
         const matches = receiptSummary.filter(r => dayjs(r.receipt_date).isSame(payment.payment_date, 'day') &&
            (r.reference ?? '') === (payment.payment_reference_number ?? ''));
         if (matches.length === 1) receipt = matches[0];
      }
      return {
         ...payment,
         invoice_number: receipt?.invoice_number ?? payment.invoice_number,
         form_of_payment: methodLabel(receipt?.method) || 'Payment',
         payment_reference_number: receipt?.reference ?? payment.payment_reference_number
      };
   });

   // Held funds are outside paymentRecords. Show the available credit before
   // this statement's draw, which is posted separately in the totals block.
   if (Number(heldCreditAvailable) > 0) {
      const receipt = heldReceiptId === undefined && receiptSummary.length === 1
         ? receiptSummary[0] : receiptSummary.find(r => r.receipt_id === heldReceiptId);
      rows.push({
         payment_date: receipt?.receipt_date,
         invoice_number: 'Held credit',
         form_of_payment: methodLabel(receipt?.method),
         payment_reference_number: receipt?.reference,
         payment_amount: -Number(heldCreditAvailable)
      });
   }
   return rows;
};

const createPaymentsSection = (doc, invoiceDetails, preferenceSettings) => {
   const { payments } = invoiceDetails;
   const { leftMargin, rightMargin, pageWidth } = preferenceSettings;
   const amountX = pageWidth - rightMargin - 100;

   // Preserve the engine subtotal. Only invoice-linked postings have already
   // reduced Beginning Balance. Neither held credit nor its draw belongs here.
   const receivedTotal = Number(payments.paymentsReceivedTotal ?? payments.paymentTotal);
   const appliedToBalance = receivedTotal !== 0 && Math.abs(receivedTotal - payments.paymentTotal) > 0.009;
   const totalLine = `Total Payments Received: ${receivedTotal.toFixed(2)}${appliedToBalance ? ' (reflected in Beginning Balance above)' : ''}`;

   renderTableSection(doc, invoiceDetails, preferenceSettings, {
      title: 'Payments',
      columns: [
         { header: 'Date', x: leftMargin + 10, width: 110, cell: row => row.payment_date ? dayjs(row.payment_date).format('MM/DD/YYYY') : '' },
         { header: 'Invoice', x: 200, width: 140, cell: row => row.invoice_number || 'No Attached Invoice' },
         { header: 'Type', x: 350, width: 90, cell: row => row.form_of_payment ?? '' },
         { header: 'Reference', x: 450, width: amountX - 450 - 12, cell: row => `${row.payment_reference_number ?? ''}` },
         { header: 'Amount', x: amountX, width: 100, align: 'right', cell: row => Number(row.payment_amount).toFixed(2) }
      ],
      rows: paymentRows(invoiceDetails),
      subtotalLines: [totalLine],
      describeRow: row => `payment ${row.payment_id ?? ''} dated ${row.payment_date ?? ''}`
   });
};

module.exports = { createPaymentsSection };
