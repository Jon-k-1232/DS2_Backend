const { round2, parseRetainerDrawId } = require('../../../payments/ledger-helpers');
/**
 * Customer payments and payments total
 * @param {*} customerPayments
 * @returns
 */
const groupAndTotalPayments = (customer_id, invoiceQueryData) => {
   const customerPayments = invoiceQueryData.customerPayments[customer_id] || [];

   // Only include payments not already applied to an existing invoice to avoid double-counting
   // (payments tied to invoices are already reflected in outstanding invoice remaining balances)
   const uninvoicedPayments = customerPayments.filter(payment => !payment.customer_invoice_id);
   const paymentTotal = round2(uninvoicedPayments.reduce((acc, payment) => acc + Number(payment.payment_amount), 0));

   // Everything received this period, invoice-applied or not. Display-only:
   // the bill lists every payment record, so its printed total must match the
   // listed rows — paymentTotal alone prints "0.00" under a column of real
   // payments (every payment is invoice-tagged) and reads as "payment not
   // registered". The invoice math still uses paymentTotal.
   const paymentsReceivedTotal = round2(customerPayments.reduce((acc, payment) => acc + Number(payment.payment_amount), 0));

   // The retainer link or draw marker survives a payment-method edit.
   const retainerPayments = uninvoicedPayments.filter(payment => payment.retainer_id != null || parseRetainerDrawId(payment.note) != null);
   const retainerPaymentTotal = round2(retainerPayments.reduce((acc, payment) => acc + Number(payment.payment_amount), 0));

   if (isNaN(paymentTotal)) {
      console.log(`Payment Total on customerID:${customer_id} is NaN`);
      throw new Error(`Payment Total on customerID:${customer_id} is NaN`);
   }
   if (paymentTotal === null || paymentTotal === undefined) {
      console.log(`Payment Total on customerID:${customer_id} is null or undefined`);
      throw new Error(`Payment Total on customerID:${customer_id} is null or undefined`);
   }
   if (typeof paymentTotal !== 'number') {
      console.log(`Payment Total on customerID:${customer_id} is not a number`);
      throw new Error(`Payment Total on customerID:${customer_id} is not a number`);
   }

   return { paymentTotal, paymentsReceivedTotal, retainerPaymentTotal, paymentRecords: customerPayments, allPaymentRecords: customerPayments };
};

module.exports = { groupAndTotalPayments };
