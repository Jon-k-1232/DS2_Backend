const invoiceService = require('../invoice-service');
const customerService = require('../../customer/customer-service');
const transactionsService = require('../../transactions/transactions-service');
const retainerService = require('../../retainer/retainer-service');
const writeOffsService = require('../../writeOffs/writeOffs-service');
const { groupByFunction } = require('../sharedInvoiceFunctions');
const { round2 } = require('../../payments/ledger-helpers');
const { billingDateToday, toISODateString } = require('../billingDate');
const paymentsService = require('../../payments/payments-service');

/**
 * Orchestrate the invoice eligibility page
 * @param {*} db
 * @param {*} accountID
 * @returns {}
 */
const findCustomersNeedingInvoices = async (db, accountID, today = billingDateToday(), period = { workThroughDate: today }) => {
   const scope=require('../../billingEntities/entity-context');
   if(require('../../../utils/auditContext').storage.getStore()?.billingScope && !scope.current()) {
      const entities=await scope.entities(db,accountID);
      const one=entity=>scope.run(entity.billing_entity_id,()=>findCustomersNeedingInvoices(db,accountID,today,period));
      // On the pool every read runs in its own short read-only transaction on its own connection (utils/auditContext),
      // so the businesses can load concurrently; the rows are still concatenated in scope.entities order. A transaction
      // shares ONE connection whose per-query context (app.billing_entity_id) interleaved queries of different businesses
      // would overwrite, so it keeps loading one business after the other.
      const perEntity=db.isTransaction ? [] : await Promise.all(entities.map(one));
      if(db.isTransaction) for(const entity of entities) perEntity.push(await one(entity));
      const rows=[];for(const r of perEntity) rows.push(...r);
      return rows;
   }
   // The business name lookup is independent of the ledger reads, so it shares their round trip.
   const eid=scope.current();
   const [[customers, invoices, transactions, retainers, writeOffs, payments], entity] = await Promise.all([
      fetchData(db, accountID, period),
      eid ? scope.requireEntity(db,accountID,eid,{active:false}) : null
   ]);
   const [invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer] = groupDataByCustomerId([invoices, transactions, retainers, writeOffs, payments]);
   const rows=invoiceEligibilityPerCustomer(customers, invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, today);
   if(!eid)return rows;
   return rows.map(r=>({...r,billing_entity_id:eid,billing_entity_name:entity.name,entity_key:`${r.customer_id}:${eid}`}));
};

module.exports = { findCustomersNeedingInvoices };

// Fetch all data needed for the invoice eligibility page
const fetchData = async (db, accountID, period) => {
   const { linkedCharges, inPeriodPayments, deferredCharges } = invoiceService.paymentWorkPeriod(db, accountID, [], period);
   const activeRetainers = retainerService.getActiveRetainers(db, accountID).clearSelect().clearOrder()
      .select('customer_retainers_and_prepayments.customer_id').count('* as retainer_count')
      .where('customer_retainers_and_prepayments.current_amount', '<', 0)
      .whereRaw('customer_retainers_and_prepayments.is_retainer_active IS NOT FALSE')
      .groupBy('customer_retainers_and_prepayments.customer_id');
   const pendingEvents = db('retainer_events as e').select('e.customer_id').count('* as event_count')
      .where('e.account_id', accountID).whereNotExists(db('customer_invoices as p').select(db.raw('1'))
         .whereRaw('p.account_id=e.account_id AND p.customer_id=e.customer_id AND (p.parent_invoice_id IS NULL OR p.parent_invoice_id=p.customer_invoice_id) AND p.created_at >= e.created_at'))
      .groupBy('e.customer_id');
   return Promise.all([
      customerService.getActiveCustomers(db, accountID),
      invoiceService.getInvoices(db, accountID).clearSelect().clearOrder().select(
         'customer_invoices.customer_id', 'customer_invoices.customer_invoice_id', 'customer_invoices.parent_invoice_id',
         'customer_invoices.invoice_number', 'customer_invoices.invoice_date', 'customer_invoices.created_at',
         'customer_invoices.remaining_balance_on_invoice'),
      // Eligibility only counts unbilled work and its stored amounts. Retain
      // the existing owned-label joins, but avoid serializing the entire work
      // history and resolving unused business/lock/catalog display columns.
      transactionsService.getActiveTransactions(db, accountID)
         .clearSelect().clearOrder().select('customer_transactions.customer_id')
         .count('* as transaction_count')
         // Match the old ordered JS Number reduction, including its rounding before round2.
         .select(db.raw(`COALESCE(SUM(customer_transactions.total_transaction::double precision
            ORDER BY customer_transactions.created_at DESC) FILTER (WHERE customer_transactions.is_transaction_billable), 0) AS billable_total`))
         .groupBy('customer_transactions.customer_id')
         .whereNull('customer_transactions.customer_invoice_id')
         // A skipped recurring period is never stamped, so it must not keep a client listed.
         .modify(transactionsService.excludeSkippedRecurring, db)
         .modify(require('../workPeriod').restrictWork, db, 'customer_transactions', period),
      db.from(activeRetainers.as('r')).fullOuterJoin(pendingEvents.as('e'), 'r.customer_id', 'e.customer_id')
         .select(db.raw('COALESCE(r.customer_id, e.customer_id) AS customer_id'), 'retainer_count', 'event_count'),
      writeOffsService.getActiveWriteOffs(db, accountID).clearSelect()
         .select('customer_writeoffs.customer_id', 'customer_writeoffs.created_at', 'customer_writeoffs.writeoff_amount')
         .where('customer_writeoffs.writeoff_amount', '<', 0),
      paymentsService.getActivePayments(db, accountID).clearSelect().clearOrder()
         .select('customer_payments.customer_id', 'customer_payments.customer_invoice_id', 'customer_payments.created_at')
         .with('linked_charges', linkedCharges)
         .leftJoin(inPeriodPayments.distinct().as('funded'), 'funded.payment_id', 'customer_payments.payment_id')
         .select(db.raw('funded.payment_id IS NOT NULL AS funded_work_in_period'))
         .whereNotExists(deferredCharges)
   ]);
};

// Group the data by customer_id
const groupDataByCustomerId = data => {
   return data.map(dataset => groupByFunction(dataset, 'customer_id'));
};

const isParent = invoice => invoice.parent_invoice_id === null || invoice.parent_invoice_id === undefined || Number(invoice.parent_invoice_id) === Number(invoice.customer_invoice_id);
const byNewest = (a, b) => {
   const dateDiff = toISODateString(b.invoice_date).localeCompare(toISODateString(a.invoice_date));
   if (dateDiff !== 0) return dateDiff;
   const createdDiff = new Date(b.created_at) - new Date(a.created_at);
   if (createdDiff !== 0) return createdDiff;
   return Number(b.customer_invoice_id) - Number(a.customer_invoice_id);
};

/**
 * Rolling-balance view of a customer's ledger for the Create Invoice grid.
 * Returns the newest parent statement(s), the outstanding amount the engine will
 * roll forward (latest snapshot of every chain dated on the newest statement date
 * — same-day duplicates are summed exactly like the engine does), and the
 * newest parent row itself.
 */
const currentChainsSummary = customerInvoices => {
   const parents = customerInvoices.filter(isParent).sort(byNewest);
   if (!parents.length) return { newestParent: null, currentParents: [], outstandingTotal: 0, outstandingRecords: [] };

   const newestParent = parents[0];
   const newestDate = toISODateString(newestParent.invoice_date);
   const currentParents = parents.filter(parent => toISODateString(parent.invoice_date) === newestDate);

   const latestByParent = new Map();
   for (const row of customerInvoices) {
      if (isParent(row)) continue;
      const id = Number(row.parent_invoice_id);
      const latest = latestByParent.get(id);
      if (!latest || (new Date(row.created_at) - new Date(latest.created_at) ||
         Number(row.customer_invoice_id) - Number(latest.customer_invoice_id)) > 0) latestByParent.set(id, row);
   }
   const outstandingRecords = currentParents
      .map(parent => latestByParent.get(Number(parent.customer_invoice_id)) || parent)
      .filter(record => Number(record.remaining_balance_on_invoice) !== 0);

   const outstandingTotal = outstandingRecords.reduce((acc, record) => acc + Number(record.remaining_balance_on_invoice), 0);
   return { newestParent, currentParents, outstandingTotal, outstandingRecords };
};

const invoiceEligibilityPerCustomer = (customers, invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, today = billingDateToday()) => {
   return customers
      .map(customer => {
         const { customer_id } = customer;
         const customerInvoices = invoicesByCustomer[customer_id] || [];
         const { newestParent, outstandingTotal, outstandingRecords } = currentChainsSummary(customerInvoices);
         const newestParentCreatedAt = newestParent ? new Date(newestParent.created_at) : null;

         // fetchData applies restrictWork, including the billing-day exception for recurring fees.
         const [work] = transactionsByCustomer[customer_id] || [];

         const [retainer] = retainersByCustomer[customer_id] || [];
         const eventCount = Number(retainer?.event_count || 0);

         // Write-offs entered since the newest statement act as credits on the next
         // one; older write-offs are already reflected in a prior statement.
         const customerWriteOffs = writeOffsByCustomer[customer_id] || [];
         const pendingWriteOffs = customerWriteOffs.filter(writeOff => Number(writeOff.writeoff_amount) < 0 && (!newestParentCreatedAt || new Date(writeOff.created_at) > newestParentCreatedAt));

         const customerPayments = paymentsByCustomer[customer_id] || [];
         const hasPendingPayment = customerPayments.some(payment => (!payment.customer_invoice_id && payment.funded_work_in_period) ||
            !newestParentCreatedAt || new Date(payment.created_at) > newestParentCreatedAt);

         const hasOpenBalance = Math.abs(outstandingTotal) >= 0.005;
         if (!hasOpenBalance && !work && !pendingWriteOffs.length && !hasPendingPayment && !eventCount) {
            return null;
         }

         const billedToday = Boolean(newestParent) && toISODateString(newestParent.invoice_date) === today;

         return {
            ...customer,
            retainer_count: Number(retainer?.retainer_count || 0),
            retainer_event_count: eventCount,
            transaction_count: Number(work?.transaction_count || 0),
            invoice_count: outstandingRecords.length,
            write_off_count: pendingWriteOffs.length,
            outstanding_invoice_total: round2(outstandingTotal),
            billable_transactions_total: round2(Number(work?.billable_total || 0)),
            last_invoice_number: newestParent ? newestParent.invoice_number : null,
            last_invoice_date: newestParent ? toISODateString(newestParent.invoice_date) : null,
            // A statement was already finalized for this customer today. The Create
            // Invoice route skips these unless allowSameDayRebill is set; the grid
            // warns and excludes them from select-all.
            billed_today: billedToday
         };
      })
      .filter(Boolean); // Removes null entries
};

module.exports._invoiceEligibilityPerCustomer = invoiceEligibilityPerCustomer;
module.exports._currentChainsSummary = currentChainsSummary;
