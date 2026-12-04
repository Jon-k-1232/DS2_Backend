const { round2 } = require('../../../payments/ledger-helpers');
const { toISODateString } = require('../../billingDate');
const { carriedByAbsorber } = require('../../absorptionMarkers');

const groupAndTotalOutstandingInvoices = (customer_id, invoiceQueryData) => {
   const customerOutstandingInvoices = invoiceQueryData.customerOutstandingInvoices[customer_id] || [];
   const customersLastInvoiceDate = invoiceQueryData.lastInvoiceDateByCustomerID[customer_id];
   const outstandingInvoiceRecords = filterInvoices(customerOutstandingInvoices, customersLastInvoiceDate, invoiceQueryData.lastInvoiceMarkerByCustomerID?.[customer_id],
      invoiceQueryData.statementNumbersByCustomerID?.[customer_id]);
   const outstandingInvoiceTotal = round2(outstandingInvoiceRecords.reduce((sum, invoice) => sum + Number(invoice.remaining_balance_on_invoice), 0));

   if (isNaN(outstandingInvoiceTotal)) {
      console.log(`Outstanding Invoice Total on customerID:${customer_id} is NaN`);
      throw new Error(`Outstanding Invoice Total on customerID:${customer_id} is NaN`);
   }
   if (outstandingInvoiceTotal === null || outstandingInvoiceTotal === undefined) {
      console.log(`Outstanding Invoice Total on customerID:${customer_id} is null or undefined`);
      throw new Error(`Outstanding Invoice Total on customerID:${customer_id} is null or undefined`);
   }
   if (typeof outstandingInvoiceTotal !== 'number') {
      console.log(`Outstanding Invoice Total on customerID:${customer_id} is not a number`);
      throw new Error(`Outstanding Invoice Total on customerID:${customer_id} is not a number`);
   }

   return { outstandingInvoiceTotal, outstandingInvoiceRecords };
};

module.exports = { groupAndTotalOutstandingInvoices };

// lastInvoiceMarker: the client's newest statement (getLastInvoiceMarkersByCustomerID), a possible absorber.
// statementNumbers: every parent statement number of the client in the business, read
// before getOutstandingInvoices pruned paid chains (createInvoiceQueries).
const filterInvoices = (rows, lastInvoiceDate, lastInvoiceMarker, statementNumbers = []) => {
   if (!lastInvoiceDate) return [];
   const lastDay = toISODateString(lastInvoiceDate);
   // Service orders each chain latest snapshot first, then older snapshots and
   // its parent. Historical paid flags must never discard a reopened/credit
   // latest snapshot. The latest row alone is authoritative, for either sign.
   const latest = new Map();
   for (const row of rows) {
      const rootId = row.parent_invoice_id ?? row.customer_invoice_id;
      if (!latest.has(rootId)) latest.set(rootId, row);
   }
   // a2b-D2, as Account Audit and AR (absorptionMarkers): a chain marked absorbed
   // by a statement that exists is carried there and never counted twice, even
   // with a stale balance. A marked chain whose absorber is missing stays billed
   // debt instead of silently dropping to $0. The absorber may be any statement of
   // the client in the business, including a fully paid one pruned from these rows.
   // A parent is a root row or a legacy self-parent, as getOutstandingInvoices selects them.
   const isParent = row => row.parent_invoice_id == null || Number(row.parent_invoice_id) === Number(row.customer_invoice_id);
   const parents = new Map(rows.filter(isParent).map(row => [row.invoice_number, row]));
   const statements = new Set([...parents.keys(), lastInvoiceMarker?.invoice_number, ...statementNumbers].filter(Boolean));
   return [...latest.values()].filter(row =>
      row.invoice_date && toISODateString(row.invoice_date) <= lastDay &&
      Number(row.remaining_balance_on_invoice) !== 0 &&
      !carriedByAbsorber([parents.get(row.invoice_number), row], statements));
};
