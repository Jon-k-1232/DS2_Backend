-- Index-only DDL. No data changes, no backfill, no audit rows.
--
-- GET /jobs/getActiveCustomerJobs/...?currentCycle=true (job-service getJobsPage) totals a client's ENTIRE ledger by
-- job version: SELECT customer_job_id, sum(CASE WHEN is_transaction_billable AND retainer_id IS NULL AND
-- customer_invoice_id IS NULL THEN total_transaction ELSE 0 END) ... WHERE account_id=? AND customer_id=? GROUP BY
-- customer_job_id (under a business scope it also reads billing_entity_id and transaction_id to resolve the line's business).
-- The only index that serves it is idx_customer_transactions_customer (customer_id): every one of the client's
-- transactions, however old, is then fetched from the table to read those columns, and sorted or hashed by job.
--
-- This index holds exactly those columns, in the grouping order: (account_id, customer_id) is the filter, customer_job_id
-- the GROUP BY (so the rows arrive already grouped, no sort or hash), and the INCLUDEd columns are everything else the
-- query reads, so it can be answered from the index alone (an index-only scan; it needs a recent VACUUM for the visibility map).
-- Cost: one more index on customer_transactions to maintain on every insert and on an update of an INCLUDEd column.
--
-- Plain CREATE INDEX takes a SHARE lock (blocks writes to customer_transactions while it builds), like 047 and 059.
-- To build without blocking writers, run this one statement by hand with CONCURRENTLY, outside a transaction
-- (psql without -1): CREATE INDEX CONCURRENTLY IF NOT EXISTS customer_transactions_account_customer_job_idx ...
CREATE INDEX IF NOT EXISTS customer_transactions_account_customer_job_idx
  ON customer_transactions (account_id, customer_id, customer_job_id)
  INCLUDE (transaction_id, billing_entity_id, is_transaction_billable, retainer_id, customer_invoice_id, total_transaction);
