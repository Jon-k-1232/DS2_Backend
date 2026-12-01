-- ============================================================
-- DS2 foreign-tenant fixture (synthetic)
-- Applied by scripts/ci/build-databases.sh on a freshly built ds2_local.
-- A long-lived local sandbox has a second tenant (account 1) for the specs that prove
-- cross-account refusals (review-rate-agreements, review-customer-delete F25, ...). A database
-- built from the schema snapshot has none, so this creates a minimal one: account 9002 with
-- one user, one customer and one job type. No real names, addresses or amounts.
--
-- Idempotent: every insert is guarded by NOT EXISTS.
-- Does not touch account 9001; test/fixtures/seed.sql still owns that fixture.
-- ============================================================

DO $$
BEGIN
   IF NOT EXISTS (SELECT 1 FROM accounts WHERE account_id = 9002) THEN
      INSERT INTO accounts(account_id, account_name, account_type, is_account_active, storage_slug)
         VALUES (9002, 'TEST FOREIGN ACCOUNT', 'business', true, 'TEST_FOREIGN_ACCOUNT');
   END IF;

   -- Same billing-entity context seed.sql sets before writing tenant rows.
   IF to_regclass('public.billing_entities') IS NOT NULL THEN
      PERFORM set_config('app.billing_entity_id',(SELECT billing_entity_id::text FROM billing_entities WHERE account_id=9002 AND is_default),true);
   END IF;

   IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = 90021) THEN
      INSERT INTO users(user_id, account_id, email, display_name, cost_rate, billing_rate, job_title, access_level, is_user_active)
         VALUES (90021, 9002, 'admin+foreign@example.test', 'Foreign Admin', 0, 0, 'Admin', 'admin', true);
   END IF;

   IF NOT EXISTS (SELECT 1 FROM customers WHERE customer_id = 900211) THEN
      INSERT INTO customers(customer_id, account_id, business_name, customer_name, display_name, is_commercial_customer, is_customer_active, is_billable, is_recurring)
         VALUES (900211, 9002, 'Initech Foreign Client LLC', 'Initech', 'Initech Foreign Client', true, true, true, false);
   END IF;

   -- No category: customer_job_types.customer_job_category_id is nullable, and categories carry
   -- the billing-entity trigger from migration 052.
   IF NOT EXISTS (SELECT 1 FROM customer_job_types WHERE job_type_id = 900211) THEN
      INSERT INTO customer_job_types(job_type_id, account_id, customer_job_category_id, job_description, book_rate, estimated_straight_time, is_job_type_active, created_by_user_id)
         VALUES (900211, 9002, NULL, 'Foreign Tenant Return', 75, 60, true, 90021);
   END IF;
END $$;

SELECT pg_catalog.setval(pg_get_serial_sequence('accounts','account_id'), GREATEST((SELECT MAX(account_id) FROM accounts), 9002), true);
SELECT pg_catalog.setval(pg_get_serial_sequence('users','user_id'), GREATEST((SELECT MAX(user_id) FROM users), 90021), true);
SELECT pg_catalog.setval(pg_get_serial_sequence('customers','customer_id'), GREATEST((SELECT MAX(customer_id) FROM customers), 900211), true);
SELECT pg_catalog.setval(pg_get_serial_sequence('customer_job_types','job_type_id'), GREATEST((SELECT MAX(job_type_id) FROM customer_job_types), 900211), true);
