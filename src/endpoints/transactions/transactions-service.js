const { storage } = require('../../utils/auditContext');

const joinOccurrence = query => query.leftJoin('public.recurring_charge_occurrences as occurrence',
   'occurrence.transaction_id', 'customer_transactions.transaction_id');

// Preserve ordinary work's owned-label joins. Only occurrence-backed fees may
// appear without a staff/catalog/job selection.
const validRelations = (query, staff = true) => query.andWhere(function () {
   this.where(function () {
      this.whereNotNull('customer_jobs.customer_job_id').whereNotNull('customer_job_types.job_type_id');
      if (staff) this.whereNotNull('users.user_id').whereNotNull('customer_general_work_descriptions.general_work_description_id');
   }).orWhere(function () {
      this.whereColumn('occurrence.account_id', 'customer_transactions.account_id')
         .whereColumn('occurrence.customer_id', 'customer_transactions.customer_id');
   });
});
// A skipped recurring period keeps its nonbillable charge row and amount as
// evidence (registers still show it), but it is never earned or billed. Money
// totals and statement eligibility leave it out. For queries on customer_transactions.
const excludeSkippedRecurring = (query, db) => query.whereNotExists(db('public.recurring_charge_occurrences as skipped').select(db.raw('1'))
   .where('skipped.state', 'skipped')
   .whereRaw('skipped.transaction_id=customer_transactions.transaction_id AND skipped.account_id=customer_transactions.account_id'));
const buildActiveTransactionsQuery = (db, accountID) => {
   return db
      .select(
         'customer_transactions.*',
         'occurrence.plan_id as recurring_plan_id',
         db.raw('customers.display_name as customer_name'),
         db.raw('users.display_name as logged_for_user_name'),
         'customer_general_work_descriptions.general_work_description',
         'customer_jobs.job_type_id',
         'customer_job_types.job_description'
      )
      .from('customer_transactions')
      .modify(joinOccurrence)
      .join('customers', function () {
         this.on('customer_transactions.customer_id', '=', 'customers.customer_id')
            .andOn('customers.account_id', '=', 'customer_transactions.account_id');
      })
      .leftJoin('users', function () {
         this.on('customer_transactions.logged_for_user_id', '=', 'users.user_id')
            .andOn('users.account_id', '=', 'customer_transactions.account_id');
      })
      .leftJoin('customer_general_work_descriptions', function () {
         this.on('customer_transactions.general_work_description_id', '=', 'customer_general_work_descriptions.general_work_description_id')
            .andOn('customer_general_work_descriptions.account_id', '=', 'customer_transactions.account_id');
      })
      .leftJoin('customer_jobs', function () {
         this.on('customer_transactions.customer_job_id', '=', 'customer_jobs.customer_job_id')
            .andOn('customer_jobs.account_id', '=', 'customer_transactions.account_id')
            .andOn('customer_jobs.customer_id', '=', 'customer_transactions.customer_id');
      })
      .leftJoin('customer_job_types', function () {
         this.on('customer_jobs.job_type_id', '=', 'customer_job_types.job_type_id')
            .andOn('customer_job_types.account_id', '=', 'customer_jobs.account_id');
      })
      .where('customer_transactions.account_id', accountID).modify(validRelations);
};

// The unsearched count needs ownership and eligibility only. The ID sets
// let Postgres check membership without fetching display rows for each charge.
const countableTransactions = (db, accountID) => {
   // In the request's all-business scope, the read views admit every physical
   // work/job row. Counting needs none of their projected attribution columns.
   const scope = storage.getStore();
   const schema = scope?.billingScope && scope.billingEntityId == null ? 'public.' : '';
   const ownedIds = (table, column) => db(table).select(column).where('account_id', accountID);
   const jobs = db(schema + 'customer_jobs').select('customer_job_id', 'customer_id')
      .where('account_id', accountID)
      .whereIn('job_type_id', ownedIds('customer_job_types', 'job_type_id'));
   const recurring = db('public.recurring_charge_occurrences').select('transaction_id', 'customer_id')
      .where('account_id', accountID).whereNotNull('transaction_id');
   return db(schema + 'customer_transactions').where('account_id', accountID)
      .whereIn('customer_id', ownedIds('customers', 'customer_id'))
      .andWhere(function () {
         this.where(function () {
            this.whereIn(['customer_job_id', 'customer_id'], jobs)
               .whereIn('logged_for_user_id', ownedIds('users', 'user_id'))
               .whereIn('general_work_description_id', ownedIds('customer_general_work_descriptions', 'general_work_description_id'));
         }).orWhereIn(['transaction_id', 'customer_id'], recurring);
      });
};

const applyTransactionsSearchFilter = (query, searchTerm) => {
   if (!searchTerm) return;

   const normalized = searchTerm.trim().toLowerCase();
   if (!normalized.length) return;

   const likeTerm = `%${normalized}%`;
   query.andWhere(builder => {
      builder
         .whereRaw('LOWER(customers.display_name) LIKE ?', [likeTerm])
         .orWhereRaw('LOWER(customer_transactions.transaction_type) LIKE ?', [likeTerm])
         .orWhereRaw('LOWER(customer_transactions.detailed_work_description) LIKE ?', [likeTerm])
         .orWhereRaw('LOWER(customer_general_work_descriptions.general_work_description) LIKE ?', [likeTerm])
         .orWhereRaw('LOWER(customer_job_types.job_description) LIKE ?', [likeTerm])
         .orWhereRaw('LOWER(users.display_name) LIKE ?', [likeTerm])
         .orWhereRaw('CAST(customer_transactions.transaction_id AS TEXT) LIKE ?', [`%${searchTerm}%`])
         .orWhereRaw('CAST(customer_transactions.customer_invoice_id AS TEXT) LIKE ?', [`%${searchTerm}%`])
         .orWhereRaw('CAST(customer_transactions.customer_id AS TEXT) LIKE ?', [`%${searchTerm}%`])
         .orWhereRaw('CAST(customer_transactions.customer_job_id AS TEXT) LIKE ?', [`%${searchTerm}%`])
         .orWhereRaw('CAST(customer_transactions.total_transaction AS TEXT) LIKE ?', [`%${searchTerm}%`])
         .orWhereRaw('CAST(customer_transactions.quantity AS TEXT) LIKE ?', [`%${searchTerm}%`])
         .orWhereRaw("TO_CHAR(customer_transactions.transaction_date, 'YYYY-MM-DD') LIKE ?", [`%${searchTerm}%`]);
   });
};

const transactionsService = {
   excludeSkippedRecurring,

   getSkippedRecurringTransactions(db, accountID, transactionIDs) {
      return db('public.recurring_charge_occurrences').select('transaction_id').where({ account_id: accountID, state: 'skipped' }).whereIn('transaction_id', transactionIDs);
   },

   // Must stay desc, used in finding if an invoice has to be created
   getActiveTransactions(db, accountID) {
      return buildActiveTransactionsQuery(db, accountID).orderBy('customer_transactions.created_at', 'desc');
   },

   async getActiveTransactionsPaginated(db, accountID, { limit, offset, searchTerm }) {
      const baseQuery = buildActiveTransactionsQuery(db, accountID);
      applyTransactionsSearchFilter(baseQuery, searchTerm);

      // Searches can match the display labels, so keep those joins for that count.
      const countQuery = searchTerm?.trim() ? baseQuery.clone().clearSelect() : countableTransactions(db, accountID);
      const countResult = await countQuery.count({ count: '*' }).first();
      const transactions = await baseQuery.orderBy('customer_transactions.created_at', 'desc')
         .orderBy('customer_transactions.transaction_id', 'desc').limit(limit).offset(offset);
      const totalCount = Number(countResult?.count || 0);

      return { transactions, totalCount };
   },

   async getActiveTransactionsForExport(db, accountID, searchTerm) {
      const exportQuery = buildActiveTransactionsQuery(db, accountID);
      applyTransactionsSearchFilter(exportQuery, searchTerm);
      return exportQuery.orderBy('customer_transactions.created_at', 'desc');
   },

   getAllSpecificCustomerJobTransactions(db, accountID, customerJobID) {
      return db
         .select('customer_transactions.*')
         .from('customer_transactions')
         .where('customer_transactions.account_id', accountID)
         .andWhere('customer_transactions.customer_job_id', customerJobID)
         .orderBy('customer_transactions.created_at', 'desc');
   },

   getTransactionsBetweenDates(db, accountID, start_date, end_date) {
      return db
         .select(
            'customer_transactions.*',
            'occurrence.plan_id as recurring_plan_id',
            'customers.business_name',
            'customers.customer_name',
            'customers.display_name',
            'customer_jobs.job_quote_amount',
            'customer_jobs.agreed_job_amount',
            'customer_jobs.current_job_total',
            'customer_jobs.job_status',
            'customer_jobs.notes as job_notes',
            'customer_job_types.job_description',
            'customer_job_types.book_rate',
            'customer_job_types.estimated_straight_time'
         )
         .from('customer_transactions')
         .modify(joinOccurrence)
         .join('customers', function () {
         this.on('customer_transactions.customer_id', '=', 'customers.customer_id')
            .andOn('customers.account_id', '=', 'customer_transactions.account_id');
      })
         .leftJoin('customer_jobs', function () {
         this.on('customer_transactions.customer_job_id', '=', 'customer_jobs.customer_job_id')
            .andOn('customer_jobs.account_id', '=', 'customer_transactions.account_id')
            .andOn('customer_jobs.customer_id', '=', 'customer_transactions.customer_id');
      })
         .leftJoin('customer_job_types', function () {
         this.on('customer_jobs.job_type_id', '=', 'customer_job_types.job_type_id')
            .andOn('customer_job_types.account_id', '=', 'customer_jobs.account_id');
      })
         .where('customer_transactions.account_id', accountID)
         .modify(validRelations, false)
         .andWhere('customer_transactions.transaction_date', '>=', start_date)
         .andWhere('customer_transactions.transaction_date', '<=', end_date);
   },

   getCustomerTransactionsByID(db, accountID, customerID) {
      return buildActiveTransactionsQuery(db, accountID)
         .where('customer_transactions.customer_id', customerID)
         .orderBy('customer_transactions.created_at', 'desc');
   },

   getTransactionsForInvoice(db, accountID, invoiceID) {
      return db.select().from('customer_transactions').where('account_id', accountID).andWhere('customer_invoice_id', invoiceID);
   },

   getSingleTransaction(db, accountID, customerID, transactionID) {
      return db.select('customer_transactions.*', db.raw('(SELECT plan_id FROM public.recurring_charge_occurrences o WHERE o.transaction_id=customer_transactions.transaction_id AND o.account_id=customer_transactions.account_id) AS recurring_plan_id')).from('customer_transactions').where('account_id', accountID).andWhere('customer_id', customerID).andWhere('transaction_id', transactionID);
   },

   getTransactionsByRetainerID(db, accountID, retainerID) {
      return db.select().from('customer_transactions').where('account_id', accountID).andWhere('retainer_id', retainerID);
   },

   // jobID may be a single id or an array of ids (e.g. every row in a job's
   // version family — see job-service.getJobFamilyIds) so callers can check
   // "is anything linked to any row in this family" in one query.
   getTransactionsByJobID(db, accountID, jobID, columns = []) {
      const query = db.select(...columns).from('customer_transactions').where('account_id', accountID);
      return Array.isArray(jobID) ? query.whereIn('customer_job_id', jobID) : query.andWhere('customer_job_id', jobID);
   },

   getTransactionsByGeneralWorkDescriptionID(db, accountID, generalWorkDescriptionID) {
      return db.select().from('customer_transactions').where('account_id', accountID).andWhere('general_work_description_id', generalWorkDescriptionID);
   },

   updateTransaction(db, updatedTransaction, accountId) {
      return db
         .update(updatedTransaction)
         .into('customer_transactions')
         .where('transaction_id', updatedTransaction.transaction_id)
         .andWhere('account_id', accountId);
   },

   deleteTransaction(db, transactionID, accountId) {
      return db.delete().from('customer_transactions').where('transaction_id', '=', transactionID).andWhere('account_id', accountId);
   },

   createTransaction(db, newTransaction) {
      return db
         .insert(newTransaction)
         .into('customer_transactions')
         .returning('*')
         .then(rows => rows[0]);
   },

   upsertTransactions(db, transactions) {
      if (!transactions.length) return [];
      return db.insert(transactions).into('customer_transactions').onConflict('transaction_id').merge();
   }
};

module.exports = transactionsService;
