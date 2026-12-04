const { runBatches, finish, mapRows } = require('../../../utils/cooperative');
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
   const [[customers, invoices, transactions, retainers, writeOffs, payments], entity] = await Promise.all([
      fetchData(db, accountID, period),
      eid ? scope.requireEntity(db,accountID,eid,{active:false}) : null
   ]);
   const [invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer] = groupDataByCustomerId([invoices, transactions, retainers, writeOffs, payments]);
   const rows=await runBatches(eligibilitySteps(customers, invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, today));
   if(!eid)return rows;
   return rows.map(r=>({...r,billing_entity_id:eid,billing_entity_name:entity.name,entity_key:`${r.customer_id}:${eid}`}));
};

module.exports = { findCustomersNeedingInvoices };

// Fetch all data needed for the invoice eligibility page
const fetchData = async (db, accountID, period) => {
   const { linkedCharges, inPeriodPayments, deferredCharges } = invoiceService.paymentWorkPeriod(db, accountID, [], period);
   // created_at_exact: the timestamp as text, with Postgres' microseconds (compareCreatedAt).
   const exact = table => db.raw('??::text AS created_at_exact', [`${table}.created_at`]);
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
      // Inactive and address-less clients too: they are listed (flagged) while they carry a balance.
      customerService.getBillingCandidates(db, accountID),
      // notes: the absorbed-chain markers (carriedByAbsorber).
      invoiceService.getInvoices(db, accountID).clearSelect().clearOrder().select(
         'customer_invoices.customer_id', 'customer_invoices.customer_invoice_id', 'customer_invoices.parent_invoice_id',
         'customer_invoices.invoice_number', 'customer_invoices.invoice_date', 'customer_invoices.created_at',
         'customer_invoices.remaining_balance_on_invoice', 'customer_invoices.notes', exact('customer_invoices')),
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
         .select('customer_writeoffs.customer_id', 'customer_writeoffs.created_at', 'customer_writeoffs.writeoff_amount', exact('customer_writeoffs'))
         .where('customer_writeoffs.writeoff_amount', '<', 0),
      paymentsService.getActivePayments(db, accountID).clearSelect().clearOrder()
         .select('customer_payments.customer_id', 'customer_payments.customer_invoice_id', 'customer_payments.created_at', exact('customer_payments'))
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

   // Latest snapshot per chain, to the microsecond; it carries the authoritative remaining.
   const latestByParent = new Map();
   for (const row of customerInvoices) {
      if (isParent(row)) continue;
      const id = Number(row.parent_invoice_id);
      const latest = latestByParent.get(id);
      if (!latest || (compareCreatedAt(row, latest) ||
         Number(row.customer_invoice_id) - Number(latest.customer_invoice_id)) > 0) latestByParent.set(id, row);
   }
   const outstandingRecords = currentParents
      .map(parent => {
         // Falls back to the parent row when the chain has no snapshot.
         const latest = latestByParent.get(Number(parent.customer_invoice_id)) || parent;
         return carriedByAbsorber([parent, latest], statementNumbers) ? null : latest;
      })
      .filter(record => record && Number(record.remaining_balance_on_invoice) !== 0);

   const outstandingTotal = outstandingRecords.reduce((acc, record) => acc + Number(record.remaining_balance_on_invoice), 0);
   return { newestParent, currentParents, outstandingTotal, outstandingRecords };
};

function* eligibilitySteps(customers, invoicesByCustomer, transactionsByCustomer, retainersByCustomer, writeOffsByCustomer, paymentsByCustomer, today = billingDateToday()) {
   const rows = yield* mapRows(customers, customer => {
         const { customer_id } = customer;
         const customerInvoices = invoicesByCustomer[customer_id] || [];
         const { newestParent, outstandingTotal, outstandingRecords } = currentChainsSummary(customerInvoices);
         // Pending = created strictly after the newest statement row, to the microsecond.
         const createdSinceStatement = row => !newestParent || compareCreatedAt(row, newestParent) === 1;

         // fetchData applies restrictWork, including the billing-day exception for recurring fees.
         const [work] = transactionsByCustomer[customer_id] || [];

         const [retainer] = retainersByCustomer[customer_id] || [];
         const eventCount = Number(retainer?.event_count || 0);

         // Write-offs entered since the newest statement act as credits on the next
         // one; older write-offs are already reflected in a prior statement.
         const customerWriteOffs = writeOffsByCustomer[customer_id] || [];
         const pendingWriteOffs = customerWriteOffs.filter(writeOff => Number(writeOff.writeoff_amount) < 0 && createdSinceStatement(writeOff));

         const customerPayments = paymentsByCustomer[customer_id] || [];
         const hasPendingPayment = customerPayments.some(payment => (!payment.customer_invoice_id && payment.funded_work_in_period) ||
            createdSinceStatement(payment));

         const hasOpenBalance = Math.abs(outstandingTotal) >= 0.005;
         if (!hasOpenBalance && !work && !pendingWriteOffs.length && !hasPendingPayment && !eventCount) {
            return null;
         }

         const billedToday = Boolean(newestParent) && toISODateString(newestParent.invoice_date) === today;

         // Listed so the balance stays visible, but never billed from the grid: an inactive
         // client, or one without an active address (getBillingCandidates' LEFT JOIN found none).
         const billingBlockedReason = customer.is_customer_active === false ? 'inactive'
            : customer.customer_info_id === null ? 'no billing address' : null;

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
            billed_today: billedToday,
            billing_blocked_reason: billingBlockedReason,
            selectable_for_billing: billingBlockedReason === null
         };
      }, 1);
   return rows.filter(Boolean);
}

module.exports._invoiceEligibilityPerCustomer = (...args) => finish(eligibilitySteps(...args));
module.exports._currentChainsSummary = currentChainsSummary;
