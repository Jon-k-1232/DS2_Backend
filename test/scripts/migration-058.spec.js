'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const assertPlainSql = require('../../scripts/plain-sql');

const filename = '058.ledger_guard_corrections.sql';
const sql = fs.readFileSync(path.join(__dirname, '../../migrations', filename), 'utf8');

function body(name) {
   const start = sql.indexOf('CREATE OR REPLACE FUNCTION ' + name + '()');
   assert(start >= 0, 'Missing ' + name);
   const end = sql.indexOf('END $$;', start);
   assert(end > start);
   return sql.slice(start, end);
}

function containsSql(guard, fragment) {
   const expected = fragment.trim().replace(/\s+/g, ' ');
   const executable = guard.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
   assert(executable.includes(expected), 'Missing SQL: ' + expected);
}

describe('058 ledger guard corrections', () => {
   it('satisfies the migration runner plain SQL contract', () => {
      assertPlainSql(sql, filename);
   });

   it('locks the old payment for either a direct manual receipt or a held-receipt credit lot', () => {
      const guard = body('ds2_receipt_payment_guard');
      containsSql(guard, `
         FROM ar_applications a
         LEFT JOIN payment_receipts r ON r.receipt_id = a.receipt_id
         LEFT JOIN client_credit_lots lot ON lot.credit_id = a.credit_id
         WHERE a.compatibility_payment_id = OLD.payment_id
           AND (r.source_kind = 'manual' OR lot.kind = 'held_receipt')
         ) THEN RAISE EXCEPTION`);
   });

   it('takes the no-op branch of the 044 recurring cutover preflight', () => {
      const preflight = fs.readFileSync(path.join(__dirname, '../../migrations/044.recurring_attribution_materialization.sql'), 'utf8');
      const literal = name => preflight.match(new RegExp(name + ":='([^\\n]+)';"))[1].replace(/''/g, "'");
      const guard = body('ds2_guard_billing_entity');
      assert(!guard.includes(literal('old_test')), '044 would rewrite the guard');
      assert(guard.includes(literal('new_test')), '044 would reject the guard');
   });

   it('only exempts the first assignment of an unprocessed payment from the admin and reason checks', () => {
      const guard = body('ds2_guard_billing_entity');
      containsSql(guard, `IF TG_TABLE_NAME='customer_payments_processed' THEN
         oldr:=oldr || jsonb_build_object('is_processed', OLD.is_payment_processed IS NOT FALSE);
         END IF;
         IF OLD.billing_entity_id IS DISTINCT FROM NEW.billing_entity_id AND NOT(TG_TABLE_NAME='customer_payments_processed' AND oldr->>'is_processed'='false' AND OLD.billing_entity_id IS NULL)`);
      assert(guard.includes("current_setting('ds2.reason',true)"));
      assert(guard.includes("lower(access_level) IN('admin','super admin')"));
   });

   it('compares the complete plan and charge scopes with NULL-safe equality', () => {
      const guard = body('ds2_recurring_occurrence_guard');
      containsSql(guard, `IF (p.account_id, p.customer_id, p.billing_entity_id)
         IS DISTINCT FROM (NEW.account_id, NEW.customer_id, NEW.billing_entity_id)
         THEN RAISE EXCEPTION 'Recurring plan scope mismatch'`);
      containsSql(guard, `IF (t.account_id, t.customer_id, t.billing_entity_id, t.transaction_type, t.is_excess_to_subscription, t.quantity)
         IS DISTINCT FROM (NEW.account_id, NEW.customer_id, NEW.billing_entity_id, 'Charge', false, 1)
         THEN RAISE EXCEPTION 'Recurring charge scope mismatch'`);
   });

   it('keeps captured tracker minutes on update before considering manual minutes or billed quantity', () => {
      const guard = body('ds2_work_cost_snapshot');
      containsSql(guard, `NEW.actual_duration_minutes:=src.duration; NEW.duration_source:='tracker actual'; changed:=false;
         ELSIF NEW.source_timesheet_entry_id IS NOT NULL THEN
            NEW.actual_duration_minutes:=OLD.actual_duration_minutes;
            NEW.duration_source:=OLD.duration_source;
         ELSIF lower(NEW.transaction_type)='time' THEN
            minutes:=NULLIF(current_setting('app.work_minutes',true),'')::numeric;`);
      containsSql(guard, `ELSIF TG_OP='INSERT' OR NEW.quantity IS DISTINCT FROM OLD.quantity THEN
         NEW.actual_duration_minutes:=NEW.quantity*60`);
   });
});
