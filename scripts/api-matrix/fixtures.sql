-- Only loaded in the fresh, socket-only cluster created by local.sh.
BEGIN;
SELECT set_config('app.billing_entity_id', billing_entity_id::text, true)
FROM billing_entities WHERE account_id = 9001 AND is_default;
INSERT INTO users (user_id,account_id,email,display_name,job_title,access_level,is_user_active)
VALUES (90098,9001,'superadmin+test@example.com','Matrix Admin','Fixture','Super Admin',true);
UPDATE users SET access_level = 'User' WHERE user_id = 90011 AND account_id = 9001;
-- The stock fixture has active mailing addresses for only two of its clients.
INSERT INTO customer_information (account_id,customer_id,customer_street,customer_city,customer_state,customer_zip,
   is_this_address_active,is_customer_mailing_address,is_customer_physical_address,is_customer_billing_address,created_by_user_id)
SELECT 9001,id,'12 Test St','Phoenix','AZ','85001',true,true,true,true,90098
FROM unnest(ARRAY[900103,900104,900105]) AS id;
-- Separate customers keep draft, correction and receipt state machines independent.
INSERT INTO customers(customer_id,account_id,business_name,customer_name,display_name,is_commercial_customer,is_customer_active,is_billable,is_recurring)
SELECT id,9001,'Matrix '||id,'Matrix '||id,'Matrix '||id,true,true,true,false FROM generate_series(91101,91107) id;
INSERT INTO customer_information(account_id,customer_id,customer_street,customer_city,customer_state,customer_zip,
   is_this_address_active,is_customer_mailing_address,is_customer_physical_address,is_customer_billing_address,created_by_user_id)
SELECT 9001,id,'12 Test St','Phoenix','AZ','85001',true,true,true,true,90098 FROM generate_series(91101,91107) id;
INSERT INTO customer_jobs(customer_job_id,account_id,customer_id,job_type_id,current_job_total,is_quote,is_job_complete,created_by_user_id)
SELECT id,9001,id,900201,0,false,false,90098 FROM generate_series(91101,91107) id;
INSERT INTO notifications (notification_id,account_id,user_id,type,title)
VALUES (91001,9001,90098,'matrix','Synthetic notification');
INSERT INTO client_integrity_flags (flag_id,account_id,customer_id,billing_entity_id,code)
SELECT id,9001,900105,billing_entity_id,'matrix_' || id FROM billing_entities
CROSS JOIN generate_series(91001,91002) id WHERE account_id=9001 AND is_default;
INSERT INTO customer_payments_processed (payment_id,account_id,customer_id,matched_customer_id,payment_amount,payment_date,
   form_of_payment,source_file,created_by_user_id)
SELECT id,9001,900101,900101,5,CURRENT_DATE,'Cash',source_file,90098
FROM (VALUES (91001,'approve.pdf'),(91002,'soft-delete.pdf'),(91003,'matrix.pdf')) AS payments(id,source_file);
INSERT INTO timesheet_entries (timesheet_entry_id,account_id,user_id,matched_user_id,employee_name,timesheet_name,time_tracker_start_date,
   time_tracker_end_date,date,entity,billing_entity_id,category,company_name,duration,notes,hold_reason,suggested_customer_id)
SELECT id,9001,90011,90011,'Eliza Smith','matrix.xlsx',CURRENT_DATE,CURRENT_DATE,CURRENT_DATE,'TEST FIXTURE ACCOUNT',
   billing_entity_id,'Accounting','Acme Corp',7,'Matrix work','low_ai_confidence',900101
FROM billing_entities CROSS JOIN generate_series(91001,91010) id WHERE account_id=9001 AND is_default;
UPDATE timesheet_entries SET hold_reason='not_billable', ai_payload='{"suggestion":{"customer_job_id":9001001}}'
WHERE account_id=9001 AND timesheet_entry_id=91007;
UPDATE timesheet_entries SET hold_reason='no_matching_job', ai_payload='{"hold":{"suggestions":[{"job_type_id":900204}]}}'
WHERE account_id=9001 AND timesheet_entry_id=91008;
INSERT INTO ai_time_tracker_transaction_suggestions(account_id,timesheet_entry_id,sanitized_notes,suggested_general_work_description_id,status)
SELECT 9001,id,'Synthetic work',90031,'pending' FROM generate_series(91007,91008) id;
INSERT INTO billing_entity_reviews (account_id,customer_id,table_name,record_id,raw_entity,source_sha256,reason_code)
SELECT 9001,900101,'timesheet_entries',timesheet_entry_id,entity,
   encode(sha256(convert_to((to_jsonb(t)-'billing_entity_id')::text,'UTF8')),'hex'),'entity_unknown'
FROM timesheet_entries t WHERE account_id=9001 AND timesheet_entry_id=91006 ON CONFLICT DO NOTHING;
-- A synthetic legacy source, independent of the client used for the FIFO proof.
INSERT INTO billing_cutovers (account_id,source,manifest,manifest_sha256)
SELECT 9001,'migration/028/default',jsonb_build_object('default_entity_id',billing_entity_id),repeat('0',64)
FROM billing_entities WHERE account_id=9001 AND is_default ON CONFLICT DO NOTHING;
INSERT INTO customer_invoices (customer_invoice_id,account_id,customer_id,customer_info_id,invoice_number,invoice_date,due_date,
   beginning_balance,total_payments,total_charges,total_write_offs,total_retainers,total_amount_due,remaining_balance_on_invoice,
   is_invoice_paid_in_full,created_by_user_id)
SELECT 91001,9001,900104,customer_info_id,'MTX-OPEN',CURRENT_DATE-30,CURRENT_DATE-10,0,0,20,0,0,20,20,false,90098
FROM customer_information WHERE account_id=9001 AND customer_id=900104 LIMIT 1;
-- An unissued invoice for the ordinary delete path.
INSERT INTO customer_invoices(customer_invoice_id,account_id,customer_id,customer_info_id,invoice_number,invoice_date,due_date,
   beginning_balance,total_payments,total_charges,total_write_offs,total_retainers,total_amount_due,remaining_balance_on_invoice,
   is_invoice_paid_in_full,created_by_user_id)
SELECT 91002,9001,900105,customer_info_id,'MTX-DRAFT',CURRENT_DATE,CURRENT_DATE,0,0,10,0,0,10,10,false,90098
FROM customer_information WHERE account_id=9001 AND customer_id=900105 LIMIT 1;
INSERT INTO billing_cutover_positions (account_id,customer_id,billing_entity_id,cutover_id,source_root_id,source_snapshot_id,opening_amount,source_sha256,basis)
SELECT i.account_id,i.customer_id,e.billing_entity_id,c.cutover_id,i.customer_invoice_id,i.customer_invoice_id,20,
   encode(sha256(convert_to((to_jsonb(i)-'billing_entity_id')::text,'UTF8')),'hex'),'Synthetic opening balance'
FROM customer_invoices i JOIN billing_entities e ON e.account_id=i.account_id AND e.is_default
JOIN billing_cutovers c ON c.account_id=i.account_id AND c.source='migration/028/default'
WHERE i.account_id=9001 AND i.customer_invoice_id=91001;

-- Reclassification requires an unfunded entry on a job shared by both businesses.
SELECT set_config('app.billing_entity_id', '', true);
INSERT INTO customer_jobs(customer_job_id,account_id,customer_id,job_type_id,current_job_total,is_quote,is_job_complete,created_by_user_id)
VALUES (91201,9001,91107,900203,0,false,false,90098);
COMMIT;
