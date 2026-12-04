'use strict';
/* eslint-disable no-console */
// Prints, WITHOUT connecting to any database, the SQL of two reads behind the Create invoices grid, for account 1:
//   1. the unbilled-work aggregate of invoiceEligibility.fetchData (the transactions count / billable_total read)
//   2. invoice-service.getWriteOffsByCustomerID (the read selecting linked_chain_root.invoice_date)
// each as one statement with its bindings inlined (knex .toString()), separated by a line '-----'.
//
//    node scripts/perf/print-eligibility-sql.js > /tmp/elig.sql
//
// knex({client:'pg'}) has no connection config, so nothing can connect; the queries are only built and rendered.
const knex = require('knex')({ client: 'pg' });
const transactionsService = require('../../src/endpoints/transactions/transactions-service');
const invoiceService = require('../../src/endpoints/invoice/invoice-service');
const { workPeriod, restrictWork } = require('../../src/endpoints/invoice/workPeriod');
const { billingDateToday } = require('../../src/endpoints/invoice/billingDate');

const ACCOUNT_ID = 1;
// The grid's default period (invoice-router: workPeriod(req.query.workThroughDate) with no workThroughDate).
const period = workPeriod(undefined, billingDateToday());

// 1. Same chain as invoiceEligibility.js, minus the Promise.all around it.
const unbilledWork = transactionsService.getActiveTransactions(knex, ACCOUNT_ID)
   .clearSelect().clearOrder().select('customer_transactions.customer_id')
   .count('* as transaction_count')
   .select(knex.raw(`COALESCE(SUM(customer_transactions.total_transaction::double precision
            ORDER BY customer_transactions.created_at DESC) FILTER (WHERE customer_transactions.is_transaction_billable), 0) AS billable_total`))
   .groupBy('customer_transactions.customer_id')
   .whereNull('customer_transactions.customer_invoice_id')
   .modify(transactionsService.excludeSkippedRecurring, knex)
   .modify(restrictWork, knex, 'customer_transactions', period);

// 2. The service method awaits its query. Hand it a db whose builders capture themselves and resolve to [] when
// awaited, so the statement is built by the real code and never sent. Example selected customers (101, 102) with
// statement markers (101: after invoice 5001, 102: legacy invoice_date) make the service build its normal gate
// join and predicate with no database lookup; the ids and dates are illustrative.
const CUSTOMER_IDS = [101, 102];
const MARKERS = { 101: { created_at: '2026-01-01T00:00:00Z', customer_invoice_id: 5001 }, 102: { invoice_date: '2026-01-01' } };
let captured;
const capturing = new Proxy(knex, {
   apply: (target, self, args) => {
      captured = target(...args);
      captured.then = resolve => resolve([]);
      return captured;
   }
});
const writeOffs = invoiceService.getWriteOffsByCustomerID(capturing, ACCOUNT_ID, CUSTOMER_IDS, MARKERS)
   // Return a string: resolving with the builder itself would invoke its overridden then() and yield [].
   .then(() => captured.toString());

writeOffs.then(writeOffsSql => {
   console.log(`-- period: ${JSON.stringify(period)}, account_id ${ACCOUNT_ID}`);
   console.log(unbilledWork.toString() + ';');
   console.log('-----');
   console.log(writeOffsSql + ';');
   console.log(`
-- Indexes the WHERE/JOIN columns would want (check pg_indexes before adding; the aggregate is per account):
-- Query 1 (unbilled work, aggregate by customer):
--   customer_transactions (account_id, customer_id) WHERE customer_invoice_id IS NULL   -- partial; the unbilled set
--       (locates unbilled rows only; the joins still visit the heap for the other columns)
--   customer_transactions (transaction_date)                                           -- period bound <= date
--   recurring_charge_occurrences (transaction_id)                                      -- LEFT JOIN, restrictWork EXISTS
--   recurring_charge_occurrences (account_id, transaction_id) WHERE state = 'skipped'  -- excludeSkippedRecurring NOT EXISTS
--   customers (account_id, customer_id)                                                -- inner join
--   customer_jobs (customer_job_id, account_id, customer_id); customer_job_types (job_type_id, account_id)
--   users (user_id, account_id); customer_general_work_descriptions (general_work_description_id, account_id)
-- Query 2 (write-offs with chain root):
--   customer_writeoffs (account_id, customer_id, created_at, writeoff_id)              -- WHERE + ORDER BY
--   customer_invoices (customer_invoice_id)                                          -- linked_invoice, linked_chain_root (PK)
--   customer_jobs (customer_job_id); customer_job_types (job_type_id)                  -- label joins (PKs)`);
});
