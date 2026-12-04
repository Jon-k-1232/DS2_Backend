const { billingDateToday, toISODateString } = require('./billingDate');
const { lastBillGate } = require('./lastBillGates');
/**
 * Restrict a payments / write-offs sub-query to rows NOT yet reflected on the
 * customer's newest statement.
 *   marker = { created_at }  → rows created strictly AFTER the newest parent row
 *                              (bill-day entries made before the run stay on that
 *                              statement instead of re-crediting the next one)
 *   marker = date/string     → legacy behaviour (created_at >= statement date)
 *   marker falsy             → customer has never been billed: every row qualifies
 */
const applyLastBillGate = (query, createdAtColumn, marker) => {
   if (!marker) return query;
   if (typeof marker === 'object' && !(marker instanceof Date) && marker.created_at) {
      // Compare against the parent row's timestamp INSIDE Postgres: a JS Date only
      // carries milliseconds, so binding the parsed value would re-select rows
      // created in the same millisecond (microsecond ties) as already-billed.
      if (marker.customer_invoice_id) {
         return query.andWhereRaw('?? > (SELECT ci_marker.created_at FROM customer_invoices ci_marker WHERE ci_marker.customer_invoice_id = ?)', [createdAtColumn, marker.customer_invoice_id]);
      }
      return query.andWhere(createdAtColumn, '>', marker.created_at);
   }
   // A marker row without a creation time (Postgres sorts it first among same-day
   // statements) uses the legacy statement-date gate, exactly as Account audit does
   // (makeStatementGate); never bind the marker object itself as a timestamp.
   if (typeof marker === 'object' && !(marker instanceof Date)) {
      return marker.invoice_date ? query.andWhere(createdAtColumn, '>=', marker.invoice_date) : query;
   }
   return query.andWhere(createdAtColumn, '>=', marker);
};
// Whether applyLastBillGate restricts anything for this marker.
const hasLastBillGate = marker =>
   Boolean(marker) && !(typeof marker === 'object' && !(marker instanceof Date) && !marker.created_at && !marker.invoice_date);

// An older parent's balance rolled into the next bill, even if its children were
// written later. Keep every parent on the last bill date and those without a gate.
const rolledIntoLastBill = (parent, lastBillDate) =>
   lastBillDate && toISODateString(parent.invoice_date) < toISODateString(lastBillDate);

/**
 * Match every literal draw marker in the batch's notes. Compare as text so a
 * padded or oversized number in a free-form note cannot alias an ID or throw.
 * Keep every matching charge: one outside the period vetoes the payment even
 * when another charge in the same note qualifies.
 */
const unbilledLinkedCharges = (db, accountID, customerIDs) => db('customer_payments as draw_payment')
   .where('draw_payment.account_id', accountID)
   .modify(q => { if (customerIDs.length) q.whereIn('draw_payment.customer_id', customerIDs); })
   .whereRaw("strpos(draw_payment.note, '[retainer_draw:') > 0")
   .joinRaw("CROSS JOIN LATERAL regexp_matches(draw_payment.note, ?, 'g') AS draw(marker)", [String.raw`\[retainer_draw:(-?[0-9]+)\]`])
   .join('customer_transactions as linked_charge', function () {
      this.on('linked_charge.account_id', 'draw_payment.account_id')
         .on('linked_charge.customer_id', 'draw_payment.customer_id')
         .on(db.raw('linked_charge.retainer_id::text = draw.marker[1]'));
   })
   .whereNull('linked_charge.customer_invoice_id')
   .whereNotNull('linked_charge.retainer_id');

// Eligibility and pricing must test every still-unbilled charge linked to the payment.
const paymentWorkPeriod = (db, accountID, customerIDs, options) => {
   const work = { workThroughDate: options.billingDate || billingDateToday(), ...options };
   const inPeriod = query => require('./workPeriod').restrictWork(query, db, 'linked_charge', work);
   const paymentIDs = () => db('linked_charges as linked_charge').select('payment_id');
   return {
      linkedCharges: unbilledLinkedCharges(db, accountID, customerIDs)
         .select('draw_payment.payment_id', 'linked_charge.transaction_id', 'linked_charge.transaction_date'),
      inPeriodPayments: paymentIDs().where(inPeriod),
      deferredCharges: paymentIDs().whereColumn('linked_charge.payment_id', 'customer_payments.payment_id').whereNot(inPeriod)
   };
};

const buildActiveInvoicesQuery = (db, accountID) =>
   db
      .select('customer_invoices.*', db.raw('customers.display_name as customer_name'), db.raw('users.display_name as created_by_user_name'))
      .from('customer_invoices')
      .join('customers', 'customer_invoices.customer_id', 'customers.customer_id')
      .join('users', 'customer_invoices.created_by_user_id', 'users.user_id')
      .where('customer_invoices.account_id', accountID);

const applyInvoicesSearchFilter = (query, searchTerm) => {
   if (!searchTerm) return;
   const normalized = String(searchTerm).trim().toLowerCase();
   if (!normalized.length) return;
   const likeTerm = `%${normalized}%`;
   query.andWhere(builder => {
      builder
         .whereRaw('LOWER(customers.display_name) LIKE ?', [likeTerm])
         .orWhereRaw('LOWER(customer_invoices.invoice_number::text) LIKE ?', [`%${normalized}%`])
         .orWhereRaw("TO_CHAR(customer_invoices.invoice_date, 'YYYY-MM-DD') LIKE ?", [`%${normalized}%`])
         .orWhereRaw("TO_CHAR(customer_invoices.due_date, 'YYYY-MM-DD') LIKE ?", [`%${normalized}%`]);
   });
};

const invoiceService = {
   // Must stay desc, used in finding if an invoice has to be created
   getInvoices(db, accountID) {
      return buildActiveInvoicesQuery(db, accountID).orderBy('customer_invoices.invoice_date', 'desc');
   },

   async getInvoicesPaginated(db, accountID, { limit, offset, searchTerm }) {
      const baseQuery = buildActiveInvoicesQuery(db, accountID);
      applyInvoicesSearchFilter(baseQuery, searchTerm);

      const sortedQuery = baseQuery.clone().orderBy('customer_invoices.invoice_date', 'desc');
      const dataQuery = sortedQuery.clone().limit(limit).offset(offset);

      const countResult = await baseQuery.clone().clearSelect().count({ count: '*' }).first();
      const invoices = await dataQuery;
      const totalCount = Number(countResult?.count || 0);

      return { invoices, totalCount };
   },

   deleteInvoice(db, customerInvoiceID, accountId) {
      return db('customer_invoices').where('customer_invoice_id', customerInvoiceID).andWhere('account_id', accountId).del();
   },

   // find most recent invoice and return the remaining balance
   // commented out 4/10/24 - fixing bug on invoice viewing, around invoice-router line 212
   // getRemainingInvoiceAmount(db, accountID, invoiceID) {
   //    return db.select('remaining_balance_on_invoice').from('customer_invoices').where('account_id', accountID).andWhere('parent_invoice_id', invoiceID).orderBy('created_at', 'desc').first();
   // },
   getRemainingInvoiceAmount(db, accountID, invoiceID) {
      return db
         .select('remaining_balance_on_invoice')
         .from('customer_invoices')
         .where('account_id', accountID)
         .andWhere(builder => {
            builder.where('parent_invoice_id', invoiceID).orWhere(qb => {
               qb.where('customer_invoice_id', invoiceID).andWhere('parent_invoice_id', null);
            });
         })
         .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'customer_invoice_id', order: 'desc' }])
         .first();
   },

   getOutstandingInvoicesBetweenDates(db, accountID, start_date, end_date) {
      return db
         .select('customer_invoices.*', db.raw('customers.display_name as customer_name'), db.raw('users.display_name as created_by_user_name'))
         .from('customer_invoices')
         .join('customers', 'customer_invoices.customer_id', 'customers.customer_id')
         .join('users', 'customer_invoices.created_by_user_id', 'users.user_id')
         .where('customer_invoices.account_id', accountID)
         .andWhere('customer_invoices.is_invoice_paid_in_full', false)
         .andWhere('customer_invoices.remaining_balance_on_invoice', '>', 0)
         .andWhere('customer_invoices.invoice_date', '>=', start_date)
         .andWhere('customer_invoices.invoice_date', '<', end_date)
         .orderBy('customer_invoices.invoice_date', 'desc');
   },

   getCustomerInvoiceByID(db, accountID, customerID) {
      return db.select('*').from('customer_invoices').where('account_id', accountID).andWhere('customer_id', customerID).orderBy('invoice_date', 'asc');
   },

   getInvoiceByInvoiceRowID(db, accountID, invoiceRowID) {
      return db
         .select(
            'customer_invoices.*',
            db.raw('customers.display_name as customer_name'),
            'customer_information.customer_street',
            'customer_information.customer_city',
            'customer_information.customer_state',
            'customer_information.customer_zip',
            'customer_information.customer_email',
            'customer_information.customer_phone'
         )
         .from('customer_invoices')
         .join('customers', 'customer_invoices.customer_id', 'customers.customer_id')
         .join('customer_information', 'customer_invoices.customer_info_id', 'customer_information.customer_info_id')
         .where('customer_invoices.account_id', accountID)
         .andWhere('customer_invoices.customer_invoice_id', invoiceRowID);
   },

   // Highest CONFORMING invoice number (PREFIX-YYYY-NNNNN), ordered by year then
   // sequence as numbers. A plain string ORDER BY let any non-conforming test or
   // legacy number (e.g. 'TEST-REG-001') sort above every real one and made the
   // next finalize throw 'Invalid invoiceNumber format'.
   // Scoped to the statement prefix and the billing YEAR so a stray number from
   // another prefix or a future year can never hijack the sequence; the first
   // statement of a new year starts at 00001 (caller falls back to <PREFIX>-<year>-00000).
   async getLastInvoiceNumber(db, accountID, { prefix = 'INV', year = new Date().getFullYear() } = {}) {
      const safePrefix = String(prefix).replace(/[^A-Z]/g, '') || 'INV';
      const safeYear = Number(year);
      const last=await db
         .select('invoice_number')
         .from('customer_invoices')
         .where('account_id', accountID)
         .andWhere(q => q.whereNull('parent_invoice_id').orWhereColumn('parent_invoice_id', 'customer_invoice_id'))
         .whereRaw('invoice_number ~ ?', [`^${safePrefix}-${safeYear}-[0-9]{5}$`])
         .orderByRaw("substring(invoice_number from '-([0-9]{5})$')::int DESC")
         .first();
      const entityId=require('../billingEntities/entity-context').current();
      if(!entityId)return last;
      const sequence=await db('billing_entity_invoice_sequences').where({account_id:Number(accountID),billing_entity_id:entityId,year:safeYear}).first();
      const recorded=Number(last?.invoice_number?.slice(-5) || 0),allocated=Number(sequence?.last_number || 0);
      const n=Math.max(recorded,allocated);
      if(n>=99999)throw require('../payments/ledger-helpers').ruleError('This business has used every invoice number for this year.',409);
      return n?{invoice_number:`${safePrefix}-${safeYear}-${String(n).padStart(5,'0')}`}:last;
   },

   createInvoice(db, invoice) {
      return db
         .insert(invoice)
         .into('customer_invoices')
         .returning('*')
         .then(rows => rows[0]);
   },

   // Returns an object vs array.
   getAccountPayToInfo(db, accountID) {
      return db
         .select(
            'accounts.*',
            'account_information.account_street',
            'account_information.account_city',
            'account_information.account_state',
            'account_information.account_zip',
            'account_information.account_email',
            'account_information.account_phone'
         )
         .from('accounts')
         .leftJoin('account_information', function () {
            this.on('accounts.account_id', '=', 'account_information.account_id')
               .andOn('account_information.is_account_mailing_address', db.raw('?', [true]))
               .andOn('account_information.is_this_address_active', db.raw('?', [true]));
         })
         .where('accounts.account_id', accountID)
         .then(rows => rows[0]);
   },

   async getLastInvoiceDatesByCustomerID(db, accountID, customerIDs) {
      const data = await db
         .select('customer_id')
         .max('invoice_date as last_invoice_date')
         .from('customer_invoices')
         .where('account_id', accountID)
         .whereIn('customer_id', customerIDs)
         .andWhere(function () {
            this.whereNull('parent_invoice_id').orWhereRaw('parent_invoice_id = customer_invoice_id');
         })
         .groupBy('customer_id')
         .orderBy('last_invoice_date', 'desc');

      return data.reduce((result, { customer_id, last_invoice_date }) => ({ ...result, [customer_id]: last_invoice_date }), {});
   },

   /**
    * Newest PARENT statement per customer, with its created_at TIMESTAMP.
    * The billing engine gates payments and write-offs on this timestamp
    * (`created_at > marker.created_at`), not on the statement DATE: a row entered
    * on bill day before the run was already reflected on that statement and must
    * not be pulled onto the next one (write-offs were being credited twice).
    * Returns { [customer_id]: { customer_invoice_id, invoice_number, invoice_date, created_at } }.
    */
   async getLastInvoiceMarkersByCustomerID(db, accountID, customerIDs, beforeIssue) {
      if (!customerIDs || !customerIDs.length) return {};
      const query = db
         .select(db.raw('DISTINCT ON (customer_id) customer_id, customer_invoice_id, invoice_number, invoice_date, created_at'))
         .from('customer_invoices')
         .where('account_id', accountID)
         .whereIn('customer_id', customerIDs)
         .andWhere(function () {
            this.whereNull('parent_invoice_id').orWhereRaw('parent_invoice_id = customer_invoice_id');
         })
         .orderByRaw('customer_id, invoice_date DESC, created_at DESC, customer_invoice_id DESC');

      // Replay the marker that was available before this parent was inserted.
      // A same-day earlier parent with NULL created_at sorts first in Postgres.
      if (beforeIssue) query.where('billing_entity_id', beforeIssue.billing_entity_id)
         .where('customer_invoice_id', '<', beforeIssue.invoice_id);
      const rows = await query;
      return rows.reduce((result, row) => ({ ...result, [row.customer_id]: row }), {});
   },

   getCustomerInvoicesByCustomerID(db, customerID, accountID) {
      return db
         .select('*')
         .from('customer_invoices')
         .where('account_id', accountID)
         .where('customer_id', customerID)
         .andWhere('is_invoice_paid_in_full', false)
         .andWhere('remaining_balance_on_invoice', '>', 0)
         .orderBy('created_at', 'desc');
   },

   async getCustomerInformation(db, accountID, customerIDs) {
      const data = await db
         .from('customers')
         .join('customer_information', 'customers.customer_id', '=', 'customer_information.customer_id')
         .select('customers.*', 'customer_information.*')
         .whereIn('customers.customer_id', customerIDs)
         .where({
            'customers.account_id': accountID,
            'customer_information.is_customer_mailing_address': true,
            'customer_information.is_this_address_active': true,
            'customer_information.account_id': accountID
         });

      return data.reduce((result, { customer_id, ...info }) => ({ ...result, [customer_id]: info }), {});
   },

   // Fetch the unbilled transactions that should appear on the customer's next
   // invoice.  Previously this filtered to `created_at >= lastBillDate` for
   // customers with a prior invoice, which silently dropped stale missed
   // billings (e.g. Wild West Jeep Tours tx#24719 — a $320 tax notice from
   // 2025-12-04 that was never picked up by the 2026-04-07 invoice).
   //
   // New behavior: pull unbilled transactions through the billing date, with no lower
   // date bound.  The date filter was acting as a stealth bug: if a transaction
   // got missed in one billing cycle, it would never bill at all because
   // every subsequent lastBillDate moved further ahead of its created_at.
   //
   // Non-billable transactions are still ignored downstream by
   // groupAndTotalTransactions (filters on is_transaction_billable), so this
   // change cannot cause non-billable work to start charging.
   async getTransactionsByCustomerID(db, accountID, customerIDs, lastBillDateLookup, options = {}) {
      // IMPORTANT column ordering: customer_transactions.* must come LAST so
      // its customer_id wins the duplicate-column race against customer_jobs.*.
      // Without this, a transaction linked to a job that belongs to a DIFFERENT
      // customer (data-entry artifact — e.g. KFP transaction pointing at a
      // JFK&A job) gets bucketed under the JOB's customer_id and silently
      // drops out of the original customer's invoice.  Found while reconciling
      // Kimmel Financial Partners: 5 transactions totaling $179 of billable
      // work were vanishing because their jobs lived under JFK&A.
      const data = await db('customer_transactions')
         .leftJoin('customer_jobs', 'customer_jobs.customer_job_id', '=', 'customer_transactions.customer_job_id')
         .leftJoin('customer_job_types', 'customer_job_types.job_type_id', '=', 'customer_jobs.job_type_id')
         .leftJoin('recurring_charge_occurrences as occurrence', 'occurrence.transaction_id', 'customer_transactions.transaction_id')
         .where(q => q.whereNull('occurrence.occurrence_id').orWhereNot('occurrence.state', 'skipped'))
         .where(q => q.where(function(){this.whereNotNull('customer_jobs.customer_job_id').whereNotNull('customer_job_types.job_type_id');}).orWhereNotNull('occurrence.occurrence_id'))
         .select(options.gridOnly ? [
            'customer_job_types.job_description', 'customer_transactions.customer_id', 'customer_transactions.customer_job_id',
            'customer_transactions.detailed_work_description', 'customer_transactions.is_transaction_billable',
            'customer_transactions.total_transaction', 'customer_transactions.retainer_id'
         ] : ['customer_jobs.*', 'customer_job_types.*', 'customer_transactions.*'])
         .select('occurrence.occurrence_id as recurring_occurrence_id')
         .where('customer_transactions.account_id', accountID)
         .whereIn('customer_transactions.customer_id', customerIDs)
         .whereNull('customer_transactions.customer_invoice_id')
         .modify(require('./workPeriod').restrictWork, db, 'customer_transactions', {
            workThroughDate: options.billingDate || billingDateToday(), ...options
         })
         .modify(query => {
            if (options.freezeHashes) query.select(db.raw(
               'md5(to_jsonb(customer_transactions)::text) as work_hash, md5(to_jsonb(occurrence)::text) as occurrence_hash'
            ));
         });

      return data.reduce((result, transaction) => {
         const { customer_id } = transaction;
         if (!result[customer_id]) result[customer_id] = [];
         result[customer_id].push(transaction);
         return result;
      }, {});
   },

   // An auto 'Retainer' payment follows its still-unbilled entry: it bills on
   // the statement that bills the entry (same work-period gate as
   // getTransactionsByCustomerID), never earlier. A future-dated funded entry's
   // payment is held back, and is picked up later even though it was created
   // before that later statement's marker. Every other payment keeps the
   // created_at statement gate.
   async getPaymentsByCustomerID(db, accountID, customerIDs, lastBillDateLookup, options = {}) {
      const { linkedCharges, inPeriodPayments, deferredCharges } = paymentWorkPeriod(db, accountID, customerIDs, options);
      // One statement: the per-client statement gates (applyLastBillGate) join as a relation.
      const gate = lastBillGate(customerIDs, lastBillDateLookup, 'customer_payments');
      const data = await db('customer_payments')
         .with('linked_charges', linkedCharges)
         // switched to left join to include payments that are not attached to an invoice through a transaction. was just a 'join'.
         .leftJoin('customer_invoices', 'customer_invoices.customer_invoice_id', '=', 'customer_payments.customer_invoice_id')
         .modify(gate.join)
         .select('customer_payments.*', db.raw('customer_invoices.invoice_number'))
         .where({
            'customer_payments.account_id': accountID
         })
         .modify(q => { if (customerIDs.length) q.whereIn('customer_payments.customer_id', customerIDs); })
         .andWhere(builder => {
            // Statement gate — see applyLastBillGate: rows already reflected on
            // the newest statement (created before its parent row) are excluded.
            builder.whereRaw(gate.predicate);
            if (customerIDs.some(id => hasLastBillGate(lastBillDateLookup[id]))) {
               builder.orWhere(deferred => deferred.whereNull('customer_payments.customer_invoice_id')
                  .whereIn('customer_payments.payment_id', inPeriodPayments));
            }
         })
         .whereNotExists(deferredCharges)
         // The old statement had no ORDER BY; every consumer now sees one stable order.
         .orderBy(['customer_payments.customer_id', 'customer_payments.created_at', 'customer_payments.payment_id']);

      return data.reduce((result, payment) => {
         const { customer_id } = payment;
         if (!result[customer_id]) result[customer_id] = [];
         result[customer_id].push(payment);
         return result;
      }, {});
   },

   async getWriteOffsByCustomerID(db, accountID, customerIDs, lastBillDateLookup) {
      const gate = lastBillGate(customerIDs, lastBillDateLookup, 'customer_writeoffs');
      const data = await db('customer_writeoffs')
         .modify(gate.join)
         .leftJoin('customer_invoices as linked_invoice', 'linked_invoice.customer_invoice_id', '=', 'customer_writeoffs.customer_invoice_id')
         // The chain root of the linked row — its invoice_date tells the engine
         // whether this write-off touches the CURRENT chain (already reflected in
         // the outstanding remaining via its snapshot) or an absorbed one (acts
         // as a credit on the next bill).
         .joinRaw(
            'LEFT JOIN customer_invoices AS linked_chain_root ON linked_chain_root.customer_invoice_id = COALESCE(linked_invoice.parent_invoice_id, linked_invoice.customer_invoice_id)'
         )
         .leftJoin('customer_jobs', 'customer_jobs.customer_job_id', '=', 'customer_writeoffs.customer_job_id')
         .leftJoin('customer_job_types', 'customer_job_types.job_type_id', '=', 'customer_jobs.job_type_id')
         .select('customer_writeoffs.*', 'customer_jobs.job_type_id', 'customer_job_types.job_description', db.raw('linked_chain_root.invoice_date as linked_chain_invoice_date'))
         .where({
            'customer_writeoffs.account_id': accountID
         })
         // Statement gate — see applyLastBillGate / lastBillGates.
         .whereRaw(gate.predicate)
         .orderBy(['customer_writeoffs.customer_id', 'customer_writeoffs.created_at', 'customer_writeoffs.writeoff_id']);

      return data.reduce((result, writeoff) => {
         const { customer_id } = writeoff;
         if (!result[customer_id]) result[customer_id] = [];
         result[customer_id].push(writeoff);
         return result;
      }, {});
   },

   async getRetainerEventsByCustomerID(db, accountID, customerIDs, markers) {
      if (!customerIDs.length) return {};
      const rows = await db('retainer_events').where({ account_id: Number(accountID) }).where(builder => {
         customerIDs.forEach(id => builder.orWhere(q => {
            q.where('customer_id', Number(id));
            applyLastBillGate(q, 'retainer_events.created_at', markers[id]);
         }));
      }).orderBy('event_id');
      return rows.reduce((out,row) => { (out[row.customer_id] ||= []).push(row); return out; },{});
   },

   async getRetainersByCustomerID(db, accountID, customerIDs, lastBillDateLookup) {
      // created_at_exact (timestamp as text) keeps Postgres' microseconds so the
      // engine picks each chain's TRUE latest snapshot (retainerCalculations);
      // a JS Date tie inside one millisecond kept the first row and printed a
      // stale retainer balance. Rows arrive in the database's own order too.
      const data = await db('customer_retainers_and_prepayments')
         .select('customer_retainers_and_prepayments.*', db.raw('customer_retainers_and_prepayments.created_at::text AS created_at_exact'))
         .where('customer_retainers_and_prepayments.account_id', accountID)
         .whereIn('customer_retainers_and_prepayments.customer_id', customerIDs.map(Number))
         .orderBy([
            { column: 'customer_retainers_and_prepayments.created_at', order: 'asc' },
            { column: 'customer_retainers_and_prepayments.retainer_id', order: 'asc' }
         ]);

      return data.reduce((result, retainer) => {
         const { customer_id } = retainer;
         if (!result[customer_id]) result[customer_id] = [];
         result[customer_id].push(retainer);
         return result;
      }, {});
   },

   /**
    * Requirements-
    * Include parent invoices that do not have children and have a remaining balance.
    * Include parent invoices along with all their children where at least one of the children still has a remaining balance.
    * Include parent invoices along with all their children where a payment has been made after the last invoice date, regardless of the remaining balance.
    *
    * statementNumbersByCustomerID (optional, filled in place): every parent statement
    * number per customer, before any chain is pruned (a2b-D2: a fully paid absorber
    * is pruned here, yet it still carries the chains it absorbed).
    */
   async getOutstandingInvoices(db, accountID, customerIDs, lastBillDateLookup, { gridOnly = false, statementNumbersByCustomerID } = {}) {
      const outstandingInvoices = {};

      // Fetch all parent invoices
      const parentInvoices = await db
         .select('*')
         .from('customer_invoices')
         .where('account_id', accountID)
         .whereIn('customer_id', customerIDs)
         .andWhere(q => q.whereNull('parent_invoice_id').orWhereColumn('parent_invoice_id', 'customer_invoice_id'))
         .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'customer_invoice_id', order: 'desc' }]);
      if (statementNumbersByCustomerID) for (const parent of parentInvoices) {
         (statementNumbersByCustomerID[parent.customer_id] = statementNumbersByCustomerID[parent.customer_id] || []).push(parent.invoice_number);
      }

      // One query for every child snapshot, grouped in memory. This used to be
      // one query per parent — N+1 across each billed customer's full history
      // on every Create Invoice run. Ordering carries the row id as a tie-break
      // so equal timestamps can never make an older snapshot look newest.
      const parentsForChildren = gridOnly
         ? parentInvoices.filter(parent => !rolledIntoLastBill(parent, lastBillDateLookup[parent.customer_id]))
         : parentInvoices;
      const parentIDs = parentsForChildren.map(parent => parent.customer_invoice_id);
      const allChildren = parentIDs.length
         ? await db.select('*').from('customer_invoices').where('account_id', accountID).whereIn('parent_invoice_id', parentIDs)
            .whereColumn('parent_invoice_id', '<>', 'customer_invoice_id')
            .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'customer_invoice_id', order: 'desc' }])
         : [];
      const childrenByParent = allChildren.reduce((acc, child) => {
         (acc[child.parent_invoice_id] = acc[child.parent_invoice_id] || []).push(child);
         return acc;
      }, {});

      // Function to handle the children of each parent
      const handleChildren = parentInvoice => {
         const children = childrenByParent[parentInvoice.customer_invoice_id] || [];
         const lastBillDate = lastBillDateLookup[parentInvoice.customer_id];

         if (!outstandingInvoices[parentInvoice.customer_id]) outstandingInvoices[parentInvoice.customer_id] = [];

         if (rolledIntoLastBill(parentInvoice, lastBillDate)) return;

         // Include parent invoices that do not have children and have a remaining balance
         if (Number(parentInvoice.remaining_balance_on_invoice) !== 0 && !children.length) {
            outstandingInvoices[parentInvoice.customer_id].push(parentInvoice);
            return;
         }

         // If the most recent child has already fully closed this chain (remaining=0, paid=true),
         // skip the whole group — older intermediate snapshots may still show remaining > 0
         // from partial payments, but the chain is done. Including them inflates the outstanding total.
         const mostRecentChild = children[0]; // sorted created_at DESC
         if (mostRecentChild && Number(mostRecentChild.remaining_balance_on_invoice) === 0 && mostRecentChild.is_invoice_paid_in_full) {
            return;
         }

         // Include parent invoices along with all their children where at least one of the children still has a remaining balance
         if (children.some(child => Number(child.remaining_balance_on_invoice) !== 0)) {
            outstandingInvoices[parentInvoice.customer_id].push(...children, parentInvoice);
            return;
         }

         // Include parent invoices along with all their children where a payment has been made after the last invoice date, regardless of the remaining balance.
         // Also include when this parent IS the most recent invoice (created_at === T_last) with fully-paid children — handles the edge case where
         // a child invoice was created before the parent due to an inverted timestamp, causing paymentAfterLastBillDate to incorrectly be false.
         // filterInvoices will still safely exclude this group if no payment is in scope (via discardedGroups).
         const isCurrentInvoice = Boolean(lastBillDate) && new Date(parentInvoice.created_at) >= new Date(lastBillDate);
         const paymentAfterLastBillDate = isCurrentInvoice || children.some(child => Number(child.remaining_balance_on_invoice) === 0 && new Date(child.created_at) > new Date(lastBillDate));

         if (paymentAfterLastBillDate) {
            outstandingInvoices[parentInvoice.customer_id].push(...children, parentInvoice);
            return;
         }
      };

      parentInvoices.forEach(handleChildren);

      return outstandingInvoices;
   },

   /**
    * Outstanding invoices of the invoice's own client, read in the invoice's billing
    * business: the last bill date and the chains come from that business only, so
    * another company's statements never show up as this invoice's carried balance.
    * Reads through the entity views report the effective business; outside a scope
    * a legacy row's business is resolved with ds2_effective_entity.
    */
   async getOutstandingInvoicesForInvoice(db, accountID, invoice) {
      let entityId = invoice.billing_entity_id ?? null;
      if (entityId == null) {
         const { rows } = await db.raw("SELECT public.ds2_effective_entity(?, 'customer_invoices', ?, NULL) AS billing_entity_id", [Number(accountID), Number(invoice.customer_invoice_id)]);
         entityId = rows[0]?.billing_entity_id ?? null;
      }
      return require('../billingEntities/entity-context').run(entityId, async () => {
         const lastBillDate = await invoiceService.getLastInvoiceDatesByCustomerID(db, accountID, [invoice.customer_id]);
         return invoiceService.getOutstandingInvoices(db, accountID, [invoice.customer_id], lastBillDate);
      });
   },

   // Update an existing invoice row. Strips joined/derived fields before writing.
   updateInvoice(db, invoice) {
      const {
         customer_invoice_id,
         customer_name,
         customer_street,
         customer_city,
         customer_state,
         customer_zip,
         customer_email,
         customer_phone,
         created_by_user_name,
         ...invoiceData
      } = invoice;
      return db('customer_invoices').where('customer_invoice_id', customer_invoice_id).andWhere('account_id', invoiceData.account_id).update(invoiceData);
   },

   // Most recent snapshot on a chain — the row carrying the authoritative
   // remaining balance after the latest payment/write-off event.
   getLatestChildInvoice(db, accountID, parentInvoiceID) {
      return db
         .select('*')
         .from('customer_invoices')
         .where('account_id', accountID)
         .andWhere('parent_invoice_id', parentInvoiceID)
         .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'customer_invoice_id', order: 'desc' }])
         .first();
   },

   /**
    * ROLLING-BALANCE ZERO-OUT. When a new parent statement absorbs the customer's
    * prior outstanding amount as its beginning_balance, the absorbed rows must stop
    * carrying a remaining balance — otherwise they keep offering themselves as
    * payable invoices in the payment pickers, the engine's same-day rule double
    * counts them, and payments get tagged to chains the date gate ignores.
    *
    * Absorption is by CHAIN IDENTITY, not by date: every row of every OTHER chain
    * that existed before the new parent (created_at < newParent.created_at) and
    * still shows remaining > 0 is zeroed and stamped with an `absorbed_by:` marker
    * so the audit engine can tell deliberate absorption from ledger drift. This
    * also covers an explicitly allowed same-day re-bill (the first statement of
    * the day is absorbed by the second instead of being summed with it).
    * Selected credit statements carry negative remainders too; exact chain IDs
    * close either sign once while preserving immutable sent rows.
    *
    * @param newParent  the freshly inserted parent row (customer_invoice_id,
    *                   invoice_number, invoice_date, created_at)
    */
   async zeroOutAbsorbedInvoices(db, accountID, customerID, newParent, absorbedRootIDs) {
      const { customer_invoice_id: newParentID, invoice_number, invoice_date } = newParent;
      // invoice_date arrives as a JS Date from `returning('*')` (node-postgres parses
      // DATE to local midnight) or as 'YYYY-MM-DD' from a plain object.
      const marker = `[absorbed_by:${invoice_number}@${toISODateString(invoice_date)}]`;
      const fallback = !Array.isArray(absorbedRootIDs);
      // The new parent's effective business; the fallback reads and writes only it.
      const newBusiness = "(SELECT ds2_effective_entity(ci_new.account_id, 'customer_invoices', ci_new.customer_invoice_id, ci_new.billing_entity_id) FROM public.customer_invoices ci_new WHERE ci_new.customer_invoice_id = ?)";
      const ownBusiness = `ds2_effective_entity(account_id, 'customer_invoices', customer_invoice_id, billing_entity_id) IS NOT DISTINCT FROM ${newBusiness}`;
      // Preferred: exactly the chains whose remaining the calculation rolled
      // into beginning_balance — every row of those chains, whatever its
      // remaining, so the chain is closed as a unit. Nothing else is touched.
      if (!fallback && !absorbedRootIDs.length) return Promise.resolve(0);
      const scoped = q => {
         q.where('account_id', accountID)
            .andWhere('customer_id', customerID)
            .andWhere('customer_invoice_id', '<>', newParentID)
            .andWhereRaw('COALESCE(parent_invoice_id, customer_invoice_id) <> ?', [newParentID]);
         if (!fallback) return q.whereIn(db.raw('COALESCE(parent_invoice_id, customer_invoice_id)'), absorbedRootIDs.map(Number));
         // Fallback (no calculation context): older positive rows, using the
         // parent's timestamp inside Postgres for microsecond-exact comparison, of
         // chains whose latest snapshot is still positive (checked per root below).
         // Only rows of the new statement's own business: the UPDATE runs under the
         // public search path, so the entity views never scope it.
         return q
            .andWhereRaw('created_at < (SELECT ci_new.created_at FROM public.customer_invoices ci_new WHERE ci_new.customer_invoice_id = ?)', [newParentID])
            .andWhere('remaining_balance_on_invoice', '>', 0)
            .andWhereRaw(ownBusiness, [newParentID]);
      };
      const query = scoped(db('customer_invoices'));
      // The fallback reads through the allocation-aware view (migration 032): a reviewed
      // split keeps its public root in the original business, and each business sees
      // its own opening slice there, even before it has a child snapshot.
      const reads = fallback ? 'billing_scope.customer_invoices' : 'customer_invoices';

      const candidates = await (fallback ? scoped(db(reads)) : query.clone()).select('*');
      const roots = [...new Set(candidates.map(r => r.parent_invoice_id || r.customer_invoice_id))];
      // A reviewed split shares one frozen root across businesses: the fallback
      // reads only the new parent's business, so this is that business's latest snapshot.
      const latestOf = root => {
         const latestQuery = db(reads).where({ account_id: accountID }).where(q => q.where('customer_invoice_id', root).orWhere('parent_invoice_id', root));
         if (fallback) latestQuery.andWhereRaw(ownBusiness, [newParentID]);
         return latestQuery.orderBy('created_at', 'desc').orderBy('customer_invoice_id', 'desc').first();
      };
      const untouched = [];
      let appended = 0;
      for (const root of roots) {
         // a2a-DEF-07: the fallback decides from the chain's latest snapshot (the parent
         // when it has none), never from an older positive row. A chain whose latest is a
         // credit or already zero is not absorbed: its credit survives, and a closed
         // chain gets no second marker.
         let latest = fallback ? await latestOf(root) : undefined;
         if (fallback && !(Number(latest?.remaining_balance_on_invoice) > 0)) {
            untouched.push(root);
            continue;
         }
         if (await require('./sentInvoiceLocks').lockNumber(db, accountID, 'customer_invoices', root) || (db.client && await db('billing_cutover_positions').where({account_id:accountID,source_root_id:root}).first())) {
            untouched.push(root);
            latest = latest || await latestOf(root);
            const { customer_invoice_id, created_at, ...copy } = latest;
            if (fallback) copy.billing_entity_id = db.raw(newBusiness, [newParentID]);
            await db('customer_invoices').insert({ ...copy, parent_invoice_id: root, remaining_balance_on_invoice: 0,
               is_invoice_paid_in_full: true, fully_paid_date: newParent.invoice_date, notes: marker, created_at: db.raw('clock_timestamp()') });
            appended++;
         }
      }
      if (untouched.length) query.whereNotIn(db.raw('COALESCE(parent_invoice_id, customer_invoice_id)'), untouched);
      return appended + await query.update({
         remaining_balance_on_invoice: 0,
         notes: db.raw(`CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || ' ' || ? END`, [marker, marker])
      });
   },

   /** All row ids of a statement chain (the root parent plus every snapshot). */
   async getInvoiceChainRowIDs(db, accountID, rootInvoiceID) {
      const rows = await db
         .select('customer_invoice_id')
         .from('customer_invoices')
         .where('account_id', accountID)
         .andWhere(function () {
            this.where('customer_invoice_id', rootInvoiceID).orWhere('parent_invoice_id', rootInvoiceID);
         });
      return rows.map(r => r.customer_invoice_id);
   },

   /**
    * Fingerprint of everything that can move a customer's balance: payments,
    * write-offs, invoice rows (count / signed sum / max id) and unbilled
    * transactions. Captured by the finalize route BEFORE it reads the ledger and
    * compared again inside the finalize transaction, so an edit, delete or insert
    * of any ledger row while the statements were rendering aborts the run
    * (created_at-based checks cannot see edits and deletes).
    */
   /**
    * Per-customer fingerprint of every ledger row a statement is priced from:
    * payments, write-offs, invoice rows, UNBILLED transactions and retainers.
    * Each table contributes `count:md5(row versions, in id order)`, so ANY field
    * change (amount, date, reference, note, active flag) changes the fingerprint
    * — a `count|sum|max id` digest missed a payment date edit, a retainer top-up
    * and an offsetting pair of edits. Read it inside the same snapshot as the
    * pricing reads (billingSnapshot.readBillingSnapshot) and compare under the
    * finalize lock (dataInsertionOrchestrator).
    *
    * A row version is the cheapest value that still changes on every write
    * (none of these tables has an updated_at):
    *   audited    id, business and the row's latest audit_events id — the capture
    *              trigger (migration 026) records every insert/update/delete.
    *   appendOnly id and business — UPDATE/DELETE is refused by an immutability
    *              trigger (024, 038), so a new id is the only possible change.
    *   full       every column. customer_invoices only: its entity view
    *              (migration 032) substitutes cutover opening slices without
    *              writing the invoice row, so no audit event marks that change.
    * The business is the view's effective billing_entity_id, so a sidecar
    * reclassification changes the fingerprint too.
    *
    * The receipt/credit subledger has no entity view: in a business scope its
    * queries are filtered to the selected billing_entity_id here, so activity in
    * another business never aborts this business's finalize.
    */
   async getLedgerFingerprint(db, accountID, customerIDs, options = {}) {
      if (!customerIDs.length) return {};
      const ids = customerIDs.map(Number);
      const entityId = require('../billingEntities/entity-context').current();
      const q = async (table, idColumn, version, { extraWhere, subledger = false } = {}) => {
         const id = `ledger.${idColumn}`;
         const business = "COALESCE(ledger.billing_entity_id::text, '')";
         let rowData = {
            full: 'to_jsonb(ledger)::text',
            audited: `${id}::text || ':' || ${business} || ':' || COALESCE(ev.last_event_id::text, '')`,
            appendOnly: `${id}::text || ':' || ${business}`
         }[version];
         if (table === 'customer_transactions' && options.workThroughDate) {
            rowData += " || COALESCE((SELECT to_jsonb(o)::text FROM recurring_charge_occurrences o WHERE o.transaction_id=ledger.transaction_id), '')";
         }
         const query = db({ ledger: table })
            .select('ledger.customer_id')
            .select(db.raw(`count(*)::text || ':' || md5(string_agg(${rowData}, '|' ORDER BY ??)) AS fp`, [id]))
            .where('ledger.account_id', accountID)
            .whereIn('ledger.customer_id', ids)
            .groupBy('ledger.customer_id');
         if (version === 'audited') {
            // One pass over these clients' audit events per table. The latest event of a
            // row always carries the row's current customer_id (ds2_audit_customer).
            const lastEvents = db('audit_events').select('entity_id').max({ last_event_id: 'event_id' })
               .where({ account_id: Number(accountID), entity: table }).whereIn('customer_id', ids).groupBy('entity_id');
            query.leftJoin(lastEvents.as('ev'), function () { this.on(db.raw(`ev.entity_id = ${id}::text`)); });
         }
         if (subledger && entityId != null) query.where('ledger.billing_entity_id', entityId);
         if (extraWhere) extraWhere(query);
         const rows = await query;
         return rows.reduce((acc, r) => ({ ...acc, [r.customer_id]: r.fp }), {});
      };
      const subledger = { subledger: true };
      const fingerprints = await Promise.all([
         q('customer_payments', 'payment_id', 'audited'),
         q('customer_writeoffs', 'writeoff_id', 'audited'),
         q('customer_invoices', 'customer_invoice_id', 'full'),
         q('customer_transactions', 'transaction_id', 'audited', { extraWhere: query => {
            query.whereNull('ledger.customer_invoice_id');
            if (options.workThroughDate) require('./workPeriod').restrictWork(query, db, 'ledger', options);
         } }),
         q('customer_retainers_and_prepayments', 'retainer_id', 'audited'),
         q('retainer_events', 'event_id', 'appendOnly'),
         q('payment_receipts', 'receipt_id', 'appendOnly', subledger),
         q('ar_obligations', 'obligation_id', 'appendOnly', subledger),
         q('ar_applications', 'application_id', 'appendOnly', subledger),
         q('client_credit_lots', 'credit_id', 'appendOnly', subledger),
         q('client_credit_events', 'event_id', 'appendOnly', subledger),
         q('receipt_events', 'event_id', 'appendOnly', subledger)
      ]);
      return ids.reduce(
         (acc, id) => ({ ...acc, [id]: fingerprints.map(part => part[id] || '0').join('/') }),
         {}
      );
   },

   /** Rows that were zeroed because the given statement absorbed them. */
   countRowsAbsorbedBy(db, accountID, customerID, invoiceNumber) {
      return db('customer_invoices')
         .where('account_id', accountID)
         .andWhere('customer_id', customerID)
         .andWhere('notes', 'like', `%[absorbed_by:${invoiceNumber}@%`)
         .count({ count: '*' })
         .first()
         .then(r => Number(r?.count || 0));
   },

   /** Newest PARENT statements for the given customers dated `dateYYYYMMDD`. */
   getParentsOnDate(db, accountID, customerIDs, dateYYYYMMDD) {
      if (!customerIDs.length) return Promise.resolve([]);
      return db
         .select('customer_invoice_id', 'customer_id', 'invoice_number', 'invoice_date', 'created_at')
         .from('customer_invoices')
         .where('account_id', accountID)
         .whereIn('customer_id', customerIDs)
         .andWhere(q => q.whereNull('parent_invoice_id').orWhereColumn('parent_invoice_id', 'customer_invoice_id'))
         .andWhereRaw('invoice_date = ?::date', [dateYYYYMMDD]);
   }
};

invoiceService.applyLastBillGate = applyLastBillGate;
invoiceService.paymentWorkPeriod = paymentWorkPeriod;
invoiceService.unbilledLinkedCharges = unbilledLinkedCharges;
module.exports = invoiceService;
