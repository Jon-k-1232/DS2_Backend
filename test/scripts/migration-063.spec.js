'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const assertPlainSql = require('../../scripts/plain-sql');

const filename = '063.sent_invoice_locks_per_business.sql';
const sql = fs.readFileSync(path.join(__dirname, '../../migrations', filename), 'utf8');
const executable = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
const containsSql = fragment => assert(executable.includes(fragment.trim().replace(/\s+/g, ' ')), 'Missing SQL: ' + fragment.trim());

// The database behavior (an existing cross-business membership no longer locks; a
// same-business member still does) is in test/integration/sent-locks-per-business.integration.spec.js.
describe('063 sent-invoice locks per business', () => {
   it('satisfies the migration runner plain SQL contract and only replaces the lock lookup', () => {
      assertPlainSql(sql, filename);
      assert.strictEqual((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
      containsSql('CREATE OR REPLACE FUNCTION ds2_locked_invoice(t text, rid integer, aid integer) RETURNS text LANGUAGE plpgsql STABLE SET search_path=public,pg_temp AS $$');
      assert(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/.test(executable.replace(/\$\$[\s\S]*?\$\$/g, '')), 'no statement outside the function body');
   });

   it('locks a member only for its issuing business, conservatively when a business is unknown', () => {
      containsSql("ds2_effective_entity(aid,t,rid,COALESCE((m.snapshot->>'billing_entity_id')::integer,(r->>'billing_entity_id')::integer)) AS record_entity");
      containsSql("COALESCE(ds2_effective_entity(i.account_id,'invoice_issues',i.invoice_id,i.billing_entity_id),");
      containsSql('WHERE x.record_entity IS NULL OR x.issuer_entity IS NULL OR x.record_entity=x.issuer_entity ORDER BY x.issued_at,x.invoice_id LIMIT 1;');
   });

   it('keeps the 029 legacy artifact rule unchanged', () => {
      const legacy = fs.readFileSync(path.join(__dirname, '../../migrations/029.entity_integrity_cutover.sql'), 'utf8');
      const rule = s => s.slice(s.indexOf('SELECT p.invoice_number INTO n FROM customer_invoices p, invoice_lock_policy policy'), s.indexOf('RETURN n;', s.indexOf('invoice_lock_policy policy'))).replace(/\s+/g, ' ');
      assert(rule(legacy).length > 100);
      assert.strictEqual(rule(sql), rule(legacy));
   });
});
