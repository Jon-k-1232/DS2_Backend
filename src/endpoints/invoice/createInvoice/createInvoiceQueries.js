const { checkCancelled } = require('../../../utils/readCancellation');
const { timed } = require('../../../utils/phaseTiming');
const invoiceService = require('../invoice-service');
const { billingDateToday } = require('../billingDate');

/**
 * Load statement inputs for the selected clients. gridOnly supplies the pricing
 * inputs for AccountsWithBalance and omits the details used to render a statement.
 */
const fetchInitialQueryItems = async (db, invoicesToCreateMap, accountID, options = {}) => {
   const { billingDate, gridOnly = false } = options;
   try {
      const customerIDs = Object.keys(invoicesToCreateMap);
      const billingYear = Number(String(billingDate || billingDateToday()).slice(0, 4));

      // The DATE lookup drives the outstanding-invoice (rolling balance) logic; the MARKER lookup
      // (newest parent row incl. its created_at timestamp) drives the payments / write-offs
      // statement gate. Both stay separate service calls: Account Audit and the path matrix
      // treat getLastInvoiceDatesByCustomerID as the engine's first boundary, and a failure
      // there must surface (savepoint rollback / 500), not be bypassed. They load in parallel.
      const [entity, lastInvoiceDateByCustomerID, lastInvoiceMarkerByCustomerID] = await timed('engine.markers', () => Promise.all([
         require('../../billingEntities/invoice-entity').selected(db, accountID),
         invoiceService.getLastInvoiceDatesByCustomerID(db, accountID, customerIDs),
         invoiceService.getLastInvoiceMarkersByCustomerID(db, accountID, customerIDs)
      ]));

      // The credit/correction/receipt evidence needs only the business and the statement markers,
      // so it loads alongside the main inputs instead of after them.
      const extrasP = timed('engine.statementExtras', () => entity
         ? require('./statementExtras').read(db, {
            accountId: Number(accountID), entityId: entity.billing_entity_id, customerIds: customerIDs.map(Number)
         }, lastInvoiceMarkerByCustomerID, billingDate, options)
         : Promise.resolve({ customerCreditLots: {}, customerCorrections: {}, customerReceipts: {} }));

      // Filled by getOutstandingInvoices from its parent read, before pruning: the
      // engine resolves `[absorbed_by:]` markers against every statement in the business.
      const statementNumbersByCustomerID = {};
      const [lastInvoiceNumber, accountPayToInfo, customerInformation, customerTransactions, customerPayments, customerWriteOffs, customerRetainers, customerOutstandingInvoices, customerRetainerEvents, extras] = await Promise.all([
         timed('engine.number', () => invoiceService.getLastInvoiceNumber(db, accountID, { year: billingYear, prefix:entity?.invoice_prefix || 'INV' })),
         gridOnly ? undefined : invoiceService.getAccountPayToInfo(db, accountID),
         gridOnly ? undefined : invoiceService.getCustomerInformation(db, accountID, customerIDs),
         timed('engine.transactions', () => invoiceService.getTransactionsByCustomerID(db, accountID, customerIDs, lastInvoiceDateByCustomerID, options)),
         timed('engine.payments', () => invoiceService.getPaymentsByCustomerID(db, accountID, customerIDs, lastInvoiceMarkerByCustomerID, options)),
         timed('engine.writeoffs', () => invoiceService.getWriteOffsByCustomerID(db, accountID, customerIDs, lastInvoiceMarkerByCustomerID)),
         timed('engine.retainers', () => invoiceService.getRetainersByCustomerID(db, accountID, customerIDs, lastInvoiceDateByCustomerID, options)),
         timed('engine.outstanding', () => invoiceService.getOutstandingInvoices(db, accountID, customerIDs, lastInvoiceDateByCustomerID, { ...options, statementNumbersByCustomerID })),
         gridOnly ? undefined : invoiceService.getRetainerEventsByCustomerID(db, accountID, customerIDs, lastInvoiceMarkerByCustomerID),
         extrasP
      ]);

      const { customerCreditLots, customerCorrections, customerReceipts } = extras;
      return {
         ...(options.workThroughDate && { workThroughDate: options.workThroughDate }),
         customerReceipts,
         customerCorrections,
         customerCreditLots,
         lastInvoiceNumber,
         billingYear,
         billingEntity:entity,
         lastInvoiceDateByCustomerID,
         lastInvoiceMarkerByCustomerID,
         accountPayToInfo: gridOnly ? undefined : require('../../billingEntities/invoice-entity').payTo(entity, accountPayToInfo),
         customerInformation,
         customerTransactions,
         customerPayments,
         customerWriteOffs,
         customerRetainers,
         customerOutstandingInvoices,
         customerRetainerEvents,
         statementNumbersByCustomerID
      };
   } catch (error) {
      checkCancelled();
      console.log(`Error fetching initial query items: ${error.message}`);
      throw error;
   }
};

// Resolve display dates for the exact parents used by the payment/write-off gates.
async function fetchStatementInputs(db, selected, accountID, options) {
   const invoiceQueryData = await fetchInitialQueryItems(db, selected, accountID, options);
   const ids = Object.values(invoiceQueryData.lastInvoiceMarkerByCustomerID).map(m => m.customer_invoice_id);
   const rows = ids.length ? await db('customer_invoices').select('customer_id', 'end_date')
      .where({ account_id: accountID }).whereIn('customer_invoice_id', ids) : [];
   return { invoiceQueryData, lastWorkThrough: Object.fromEntries(rows.map(r => [r.customer_id, r.end_date])) };
}

module.exports = { fetchInitialQueryItems, fetchStatementInputs };
