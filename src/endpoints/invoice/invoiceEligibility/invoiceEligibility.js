const invoiceService = require('../invoice-service');
const customerService = require('../../customer/customer-service');
const transactionsService = require('../../transactions/transactions-service');
const retainerService = require('../../retainer/retainer-service');
const writeOffsService = require('../../writeOffs/writeOffs-service');
const { groupByFunction } = require('../sharedInvoiceFunctions');
const { round2 } = require('../../payments/ledger-helpers');
const { billingDateToday, toISODateString } = require('../billingDate');
const paymentsService = require('../../payments/payments-service');
const { carriedByAbsorber } = require('../absorptionMarkers');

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
   const [[customers, invoices, transactions, retainers, writeOffs, payments, events], entity] = await Promise.all([
      fetchData(db, accountID, period),
      eid ? scope.requireEntity(db,accountID,eid,{active:false}) : null
   ]);
   const [invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, eventsByCustomer] = groupDataByCustomerId([invoices, transactions, retainers, writeOffs, payments, events]);
   const rows=invoiceEligibilityPerCustomer(customers, invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, today, eventsByCustomer);
   if(!eid)return rows;
   return rows.map(r=>({...r,billing_entity_id:eid,billing_entity_name:entity.name,entity_key:`${r.customer_id}:${eid}`}));
};

module.exports = { findCustomersNeedingInvoices };

// Fetch all data needed for the invoice eligibility page
const fetchData = async (db, accountID, period) => {
   const { linkedCharges, inPeriodPayments, deferredCharges } = invoiceService.paymentWorkPeriod(db, accountID, [], period);
   // created_at_exact: the timestamp as text, with Postgres' microseconds (compareCreatedAt).
   const exact = table => db.raw('??::text AS created_at_exact', [`${table}.created_at`]);
   return Promise.all([
      // Inactive and address-less clients too: they are listed (flagged) while they carry a balance.
      customerService.getBillingCandidates(db, accountID),
      invoiceService.getInvoices(db, accountID).select(exact('customer_invoices')),
      // Eligibility only counts unbilled work and its stored amounts. Retain
      // the existing owned-label joins, but avoid serializing the entire work
      // history and resolving unused business/lock/catalog display columns.
      transactionsService.getActiveTransactions(db, accountID)
         .clearSelect().select('customer_transactions.customer_id','customer_transactions.customer_invoice_id','customer_transactions.transaction_date','customer_transactions.is_transaction_billable','customer_transactions.total_transaction')
         .whereNull('customer_transactions.customer_invoice_id')
         // A skipped recurring period is never stamped, so it must not keep a client listed.
         .modify(transactionsService.excludeSkippedRecurring, db)
         .modify(require('../workPeriod').restrictWork, db, 'customer_transactions', period),
      retainerService.getActiveRetainers(db, accountID),
      writeOffsService.getActiveWriteOffs(db, accountID).select(exact('customer_writeoffs')),
      paymentsService.getActivePayments(db, accountID)
         .select(exact('customer_payments'))
         .with('linked_charges', linkedCharges)
         .leftJoin(inPeriodPayments.distinct().as('funded'), 'funded.payment_id', 'customer_payments.payment_id')
         .select(db.raw('funded.payment_id IS NOT NULL AS funded_work_in_period'))
         .whereNotExists(deferredCharges),
      db('retainer_events as e').where('e.account_id',accountID).whereNotExists(db('customer_invoices as p').select(db.raw('1')).whereRaw('p.account_id=e.account_id AND p.customer_id=e.customer_id AND (p.parent_invoice_id IS NULL OR p.parent_invoice_id=p.customer_invoice_id) AND p.created_at >= e.created_at'))
   ]);
};

// Group the data by customer_id
const groupDataByCustomerId = data => {
   return data.map(dataset => groupByFunction(dataset, 'customer_id'));
};

const isParent = invoice => invoice.parent_invoice_id === null || invoice.parent_invoice_id === undefined || Number(invoice.parent_invoice_id) === Number(invoice.customer_invoice_id);

// Postgres keeps microseconds, a JS Date only milliseconds: two rows written in the
// same millisecond as the statement must land on the same side of the gate as in the
// engine (applyLastBillGate compares inside Postgres). fetchData selects
// `created_at::text AS created_at_exact`; padded to six fractional digits that text
// orders exactly like the timestamp. Rows without it (unit fixtures) compare as Dates.
const EXACT_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?$/;
const exactCreatedAt = row => {
   const m = typeof row?.created_at_exact === 'string' ? EXACT_TIMESTAMP.exec(row.created_at_exact.trim()) : null;
   return m ? `${m[1]} ${m[2]}.${(m[3] || '').padEnd(6, '0')}` : null;
};
// Sign of (a.created_at − b.created_at), microsecond-exact when both rows carry created_at_exact.
const compareCreatedAt = (a, b) => {
   const ea = exactCreatedAt(a), eb = exactCreatedAt(b);
   if (ea !== null && eb !== null) return ea === eb ? 0 : ea < eb ? -1 : 1;
   return Math.sign(new Date(a.created_at) - new Date(b.created_at));
};

const byNewest = (a, b) => {
   const dateDiff = toISODateString(b.invoice_date).localeCompare(toISODateString(a.invoice_date));
   if (dateDiff !== 0) return dateDiff;
   return compareCreatedAt(b, a) || Number(b.customer_invoice_id) - Number(a.customer_invoice_id);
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
   // a2b-D2, as the engine (filterInvoices): a chain marked absorbed by a statement of
   // this client in the business is carried there and never counted again, even with a
   // stale balance. A marked chain whose absorber is missing keeps its balance.
   const statementNumbers = new Set(parents.map(parent => parent.invoice_number).filter(Boolean));

   const outstandingRecords = currentParents
      .map(parent => {
         const chainRows = customerInvoices.filter(row => !isParent(row) && Number(row.parent_invoice_id) === Number(parent.customer_invoice_id));
         // Latest snapshot carries the authoritative remaining (falls back to the parent row).
         const latest = chainRows.sort((a, b) => compareCreatedAt(b, a) || Number(b.customer_invoice_id) - Number(a.customer_invoice_id))[0] || parent;
         return carriedByAbsorber([parent, latest], statementNumbers) ? null : latest;
      })
      .filter(record => record && Number(record.remaining_balance_on_invoice) !== 0);

   const outstandingTotal = outstandingRecords.reduce((acc, record) => acc + Number(record.remaining_balance_on_invoice), 0);
   return { newestParent, currentParents, outstandingTotal, outstandingRecords };
};

const invoiceEligibilityPerCustomer = (customers, invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, today = billingDateToday(), eventsByCustomer = {}) => {
   return customers
      .map(customer => {
         const { customer_id } = customer;
         const customerInvoices = invoicesByCustomer[customer_id] || [];
         const { newestParent, outstandingTotal, outstandingRecords } = currentChainsSummary(customerInvoices);
         // Pending = created strictly after the newest statement row, to the microsecond.
         const createdSinceStatement = row => !newestParent || compareCreatedAt(row, newestParent) === 1;

         // fetchData applies restrictWork, including the billing-day exception for recurring fees.
         const unbilledTransactions = transactionsByCustomer[customer_id] || [];

         const customerRetainers = retainersByCustomer[customer_id] || [];
         const customerActiveRetainers = customerRetainers.filter(retainer => Number(retainer.current_amount) < 0 && retainer.is_retainer_active !== false);

         // Write-offs entered since the newest statement act as credits on the next
         // one; older write-offs are already reflected in a prior statement.
         const customerWriteOffs = writeOffsByCustomer[customer_id] || [];
         const pendingWriteOffs = customerWriteOffs.filter(writeOff => Number(writeOff.writeoff_amount) < 0 && createdSinceStatement(writeOff));

         const customerPayments = paymentsByCustomer[customer_id] || [];
         const pendingPayments = customerPayments.filter(payment => (!payment.customer_invoice_id && payment.funded_work_in_period) ||
            createdSinceStatement(payment));

         const hasOpenBalance = Math.abs(outstandingTotal) >= 0.005;
         if (!hasOpenBalance && !unbilledTransactions.length && !pendingWriteOffs.length && !pendingPayments.length && !(eventsByCustomer[customer_id] || []).length) {
            return null;
         }

         // Dollar totals — used by the frontend filter to hide zero-balance rows without
         // running the full invoice calculation for every customer.
         const billableTransactionsTotal = unbilledTransactions
            .filter(t => t.is_transaction_billable)
            .reduce((acc, t) => acc + Number(t.total_transaction || 0), 0);

         const billedToday = Boolean(newestParent) && toISODateString(newestParent.invoice_date) === today;

         // Listed so the balance stays visible, but never billed from the grid: an inactive
         // client, or one without an active address (getBillingCandidates' LEFT JOIN found none).
         const billingBlockedReason = customer.is_customer_active === false ? 'inactive'
            : customer.customer_info_id === null ? 'no billing address' : null;

         return {
            ...customer,
            retainer_count: customerActiveRetainers.length,
            retainer_event_count: (eventsByCustomer[customer_id] || []).length,
            transaction_count: unbilledTransactions.length,
            invoice_count: outstandingRecords.length,
            write_off_count: pendingWriteOffs.length,
            outstanding_invoice_total: round2(outstandingTotal),
            billable_transactions_total: round2(billableTransactionsTotal),
            last_invoice_number: newestParent ? newestParent.invoice_number : null,
            last_invoice_date: newestParent ? toISODateString(newestParent.invoice_date) : null,
            // A statement was already finalized for this customer today. The Create
            // Invoice route skips these unless allowSameDayRebill is set; the grid
            // warns and excludes them from select-all.
            billed_today: billedToday,
            billing_blocked_reason: billingBlockedReason,
            selectable_for_billing: billingBlockedReason === null
         };
      })
      .filter(Boolean); // Removes null entries
};

module.exports._invoiceEligibilityPerCustomer = invoiceEligibilityPerCustomer;
module.exports._currentChainsSummary = currentChainsSummary;
