-- Run after 058 in a seeded, disposable database. Fixture rows roll back.
BEGIN;
SET LOCAL search_path = public, pg_temp;
SET LOCAL app.billing_entity_id = '';
SET LOCAL app.actor_user_id = '';
SET LOCAL ds2.reason = '';
DO $checks$
DECLARE
   aid integer; eid integer; admin_id integer; description_id integer; cid integer;
   payment integer; receipt bigint; lot bigint; obligation bigint; application bigint;
   processed integer; pending integer; plan integer; charge integer; tracker integer; work integer;
   title text := '058 guard check ' || txid_current();
BEGIN
   SELECT e.account_id, e.billing_entity_id, u.user_id, d.general_work_description_id
   INTO STRICT aid, eid, admin_id, description_id
   FROM billing_entities e JOIN users u USING (account_id)
   JOIN customer_general_work_descriptions d USING (account_id)
   WHERE e.active AND lower(u.access_level) IN ('admin', 'super admin')
   ORDER BY e.billing_entity_id, u.user_id, d.general_work_description_id LIMIT 1;

   INSERT INTO customers(account_id, customer_name, display_name, is_commercial_customer, is_customer_active, is_billable, is_recurring)
   VALUES (aid, title, title, true, true, true, false) RETURNING customer_id INTO cid;

   -- 1. Hold the entire receipt, then apply the lot to an obligation.
   INSERT INTO payment_receipts(account_id, customer_id, billing_entity_id, amount, receipt_date, method)
   VALUES (aid, cid, eid, 10, current_date, 'check') RETURNING receipt_id INTO receipt;
   INSERT INTO client_credit_lots(account_id, customer_id, billing_entity_id, receipt_id, origin_receipt_id, kind, amount, effective_date, source_key)
   VALUES (aid, cid, eid, receipt, receipt, 'held_receipt', 10, current_date, title) RETURNING credit_id INTO lot;
   INSERT INTO ar_obligations(account_id, customer_id, billing_entity_id, amount, effective_date, source_kind, source_key)
   VALUES (aid, cid, eid, 10, current_date, 'statement', title) RETURNING obligation_id INTO obligation;
   INSERT INTO customer_payments(account_id, customer_id, billing_entity_id, payment_amount, payment_date, created_by_user_id)
   VALUES (aid, cid, eid, -10, current_date, admin_id) RETURNING payment_id INTO payment;
   INSERT INTO ar_applications(account_id, customer_id, billing_entity_id, obligation_id, credit_id, amount, effective_date, source_kind, source_key, compatibility_payment_id)
   VALUES (aid, cid, eid, obligation, lot, 10, current_date, 'held_receipt', title, payment) RETURNING application_id INTO application;
   INSERT INTO client_credit_events(account_id, customer_id, billing_entity_id, credit_id, amount, direction, kind, application_id, effective_date, reason)
   VALUES (aid, cid, eid, lot, 10, -1, 'application', application, current_date, title);
   BEGIN
      UPDATE customer_payments SET note = title WHERE payment_id = payment;
      RAISE EXCEPTION '1: credit-funded payment update succeeded';
   EXCEPTION WHEN SQLSTATE 'P0409' THEN
      IF SQLERRM NOT LIKE 'Receipt application is immutable%' THEN RAISE; END IF;
   END;
   BEGIN
      DELETE FROM customer_payments WHERE payment_id = payment;
      RAISE EXCEPTION '1: credit-funded payment delete succeeded';
   EXCEPTION WHEN SQLSTATE 'P0409' THEN
      IF SQLERRM NOT LIKE 'Receipt application is immutable%' THEN RAISE; END IF;
   END;

   -- 2. The first assignment is free only for a genuinely pending payment.
   INSERT INTO customer_payments_processed(account_id, customer_id, is_payment_processed)
   VALUES (aid, cid, false) RETURNING payment_id INTO pending;
   UPDATE customer_payments_processed SET billing_entity_id = eid WHERE payment_id = pending;
   INSERT INTO customer_payments_processed(account_id, customer_id, is_payment_processed)
   VALUES (aid, cid, true) RETURNING payment_id INTO processed;
   BEGIN
      UPDATE customer_payments_processed SET billing_entity_id = eid WHERE payment_id = processed;
      RAISE EXCEPTION '2: processed payment moved without a reason';
   EXCEPTION WHEN SQLSTATE 'P0400' THEN
      IF SQLERRM <> 'Entity reclassification requires a reason' THEN RAISE; END IF;
   END;
   PERFORM set_config('ds2.reason', title, true);
   BEGIN
      UPDATE customer_payments_processed SET billing_entity_id = eid WHERE payment_id = processed;
      RAISE EXCEPTION '2: processed payment moved without an admin';
   EXCEPTION WHEN SQLSTATE 'P0403' THEN
      IF SQLERRM <> 'Only admins can reclassify work' THEN RAISE; END IF;
   END;
   PERFORM set_config('app.actor_user_id', admin_id::text, true);
   UPDATE customer_payments_processed SET billing_entity_id = eid WHERE payment_id = processed;

   -- 3. Exercise a NULL plan customer and a NULL charge entity independently.
   INSERT INTO recurring_customers(account_id, billing_entity_id, subscription_frequency, bill_on_date,
                                  recurring_bill_amount, start_date, is_recurring_customer_active, created_by_user_id)
   VALUES (aid, eid, 'monthly', 1, 10, current_date, true, admin_id) RETURNING recurring_customer_id INTO plan;
   INSERT INTO customer_transactions(account_id, customer_id, billing_entity_id, transaction_date, transaction_type,
          logged_for_user_id, general_work_description_id, quantity, unit_cost, total_transaction, is_transaction_billable,
          is_excess_to_subscription, created_by_user_id)
   VALUES (aid, cid, eid, current_date, 'Charge', admin_id, description_id, 1, 10, 10, true, false, admin_id)
   RETURNING transaction_id INTO charge;
   UPDATE customer_transactions SET billing_entity_id = NULL WHERE transaction_id = charge;
   BEGIN
      INSERT INTO recurring_charge_occurrences(account_id, customer_id, billing_entity_id, plan_id, period_start, period_end,
             due_date, snapshot_amount, snapshot_description, plan_version, state, reason, source)
      VALUES (aid, cid, eid, plan, current_date, current_date, current_date, 10, title, 1, 'skipped', title, title);
      RAISE EXCEPTION '3: plan with NULL customer accepted';
   EXCEPTION WHEN SQLSTATE 'P0409' THEN
      IF SQLERRM <> 'Recurring plan scope mismatch' THEN RAISE; END IF;
   END;
   UPDATE recurring_customers SET customer_id = cid WHERE recurring_customer_id = plan;
   BEGIN
      INSERT INTO recurring_charge_occurrences(account_id, customer_id, billing_entity_id, plan_id, period_start, period_end,
             due_date, snapshot_amount, snapshot_description, plan_version, state, reason, source, transaction_id)
      VALUES (aid, cid, eid, plan, current_date, current_date, current_date, 10, title, 1, 'generated', title, title, charge);
      RAISE EXCEPTION '3: charge with NULL business accepted';
   EXCEPTION WHEN SQLSTATE 'P0409' THEN
      IF SQLERRM <> 'Recurring charge scope mismatch' THEN RAISE; END IF;
   END;

   -- 4. Reprice seven actual minutes twice, including with caller-supplied minutes.
   INSERT INTO timesheet_entries(account_id, billing_entity_id, user_id, matched_user_id, timesheet_name,
          time_tracker_start_date, time_tracker_end_date, date, duration, notes)
   VALUES (aid, eid, admin_id, admin_id, title, current_date, current_date, current_date, 7, title)
   RETURNING timesheet_entry_id INTO tracker;
   INSERT INTO customer_transactions(account_id, customer_id, billing_entity_id, transaction_date, transaction_type,
          logged_for_user_id, general_work_description_id, quantity, unit_cost, total_transaction, is_transaction_billable,
          is_excess_to_subscription, created_by_user_id, source_timesheet_entry_id)
   VALUES (aid, cid, eid, current_date, 'Time', admin_id, description_id, 0.2, 100, 20, true, false, admin_id, tracker)
   RETURNING transaction_id INTO work;
   PERFORM set_config('app.work_minutes', '', true);
   UPDATE customer_transactions SET quantity = 0.3, total_transaction = 30 WHERE transaction_id = work;
   IF NOT EXISTS (SELECT FROM customer_transactions WHERE transaction_id = work AND quantity = 0.3
                  AND actual_duration_minutes = 7 AND duration_source = 'tracker actual' AND standard_value_snapshot = 30) THEN
      RAISE EXCEPTION '4: billing quantity changed the captured tracker minutes or failed to reprice the work';
   END IF;
   PERFORM set_config('app.work_minutes', '24', true);
   UPDATE customer_transactions SET quantity = 0.4, total_transaction = 40 WHERE transaction_id = work;
   IF NOT EXISTS (SELECT FROM customer_transactions t JOIN timesheet_entries s ON s.timesheet_entry_id=t.source_timesheet_entry_id
                  WHERE t.transaction_id = work AND s.duration = 7 AND t.actual_duration_minutes = s.duration
                  AND t.duration_source = 'tracker actual' AND t.quantity = 0.4 AND t.standard_value_snapshot = 40) THEN
      RAISE EXCEPTION '4: caller minutes overrode tracker minutes or the charge was not repriced';
   END IF;
END $checks$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
