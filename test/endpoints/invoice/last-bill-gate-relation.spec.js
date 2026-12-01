const { expect } = require('chai');
const knex = require('knex')({ client: 'pg' });
const { gateRow, buildGateRelation, gatePredicate, lastBillGate } = require('../../../src/endpoints/invoice/lastBillGates');

// The gate relation must reproduce invoice-service.applyLastBillGate kind for kind.
describe('statement gate relation', () => {
   const created = new Date('2026-11-01T10:00:00Z');

   it('none: no marker, or a marker object with neither created_at nor invoice_date', () => {
      for (const marker of [undefined, null, '', { customer_invoice_id: 9 }, { created_at: null, invoice_date: null }]) {
         expect(gateRow(5, marker), String(marker)).to.deep.equal({ customer_id: 5, kind: 'none', marker_invoice_id: null, gate_ts: null });
      }
   });

   it('after_invoice: created_at and an id compare against the parent row inside Postgres', () => {
      expect(gateRow('7', { customer_invoice_id: 9, created_at: created, invoice_date: '2026-11-01' }))
         .to.deep.equal({ customer_id: '7', kind: 'after_invoice', marker_invoice_id: 9, gate_ts: null });
   });

   it('after_ts: created_at without an id binds that value', () => {
      expect(gateRow(7, { created_at: created, invoice_date: '2026-11-01' }))
         .to.deep.equal({ customer_id: 7, kind: 'after_ts', marker_invoice_id: null, gate_ts: created });
   });

   it('on_or_after: invoice_date (even beside an id with no created_at), a string or a Date marker', () => {
      const row = gate => ({ customer_id: 7, kind: 'on_or_after', marker_invoice_id: null, gate_ts: gate });
      expect(gateRow(7, { customer_invoice_id: 9, created_at: null, invoice_date: '2026-11-01' })).to.deep.equal(row('2026-11-01'));
      expect(gateRow(7, '2026-10-31')).to.deep.equal(row('2026-10-31'));
      expect(gateRow(7, created)).to.deep.equal(row(created));
   });

   it('builds one row and four bindings per distinct listed client, in order', () => {
      const markers = { 1: null, 2: { customer_invoice_id: 9, created_at: created }, 3: '2026-10-31' };
      const { rows, bindings, sql } = buildGateRelation(['1', '2', '3', '2'], markers);
      expect(rows.map(r => r.kind)).to.deep.equal(['none', 'after_invoice', 'on_or_after']);
      expect(bindings).to.deep.equal(['1', 'none', null, null, '2', 'after_invoice', 9, null, '3', 'on_or_after', null, '2026-10-31']);
      expect(sql.match(/\?::int, \?::text, \?::int, \?::timestamp/g)).to.have.lengthOf(3);
      expect(sql).to.match(/AS gate$/);
   });

   it('the same integer listed two ways stays one gate row per client, so a join cannot multiply ledger rows', () => {
      const markers = { 7: { created_at: created }, '007': { customer_invoice_id: 9, created_at: created } };
      const { rows, bindings, sql } = buildGateRelation([7, '007'], markers);
      // Both gates are kept (the old OR chain qualified a row if either did) ...
      expect(rows.map(r => [r.customer_id, r.kind])).to.deep.equal([[7, 'after_ts'], ['007', 'after_invoice']]);
      expect(bindings).to.have.lengthOf(8);
      // ... and the relation folds them to ONE row per integer customer_id.
      expect(sql).to.include('GROUP BY g.customer_id) AS gate');
      expect(sql).to.include("bool_or(g.kind = 'none') AS unrestricted");
      expect(sql).to.include("min(CASE g.kind WHEN 'after_invoice' THEN gate_invoice.created_at WHEN 'after_ts' THEN g.gate_ts END) AS after_ts");
      expect(sql).to.include("min(CASE g.kind WHEN 'on_or_after' THEN g.gate_ts END) AS from_ts");
   });

   it('a missing marker invoice compares against NULL (no rows), never a fallback', () => {
      const { rows, sql } = buildGateRelation([4], { 4: { customer_invoice_id: 987654, created_at: created } });
      expect(rows[0]).to.include({ kind: 'after_invoice', marker_invoice_id: 987654 });
      expect(sql).to.include('LEFT JOIN customer_invoices AS gate_invoice ON gate_invoice.customer_invoice_id = g.marker_invoice_id');
      const predicate = gatePredicate('t.created_at');
      expect(predicate).to.equal('(gate.unrestricted OR t.created_at > gate.after_ts OR t.created_at >= gate.from_ts)');
      expect(predicate).not.to.match(/coalesce|IS NULL/i);
   });

   it('an empty client list has no gate: no join, an always-true predicate, nothing bound', () => {
      expect(buildGateRelation([], {})).to.deep.equal({ rows: [], bindings: [], sql: '' });
      const gate = lastBillGate([], {}, 'customer_payments');
      expect(gate.predicate).to.equal('true');
      const query = gate.join(knex('customer_payments')).toSQL();
      expect(query.sql).to.equal('select * from "customer_payments"');
      expect(query.bindings).to.deep.equal([]);
   });

   it('a client list joins the relation once, on the table that is read', () => {
      const gate = lastBillGate([1, 2], { 2: '2026-10-31' }, 'customer_writeoffs');
      const { sql, bindings } = gate.join(knex('customer_writeoffs')).toSQL();
      expect(sql).to.match(/^select \* from "customer_writeoffs" JOIN \(SELECT g\.customer_id,/);
      expect(sql).to.match(/AS gate ON gate\.customer_id = customer_writeoffs\.customer_id$/);
      expect(bindings).to.deep.equal([1, 'none', null, null, 2, 'on_or_after', null, '2026-10-31']);
      expect(gate.predicate).to.equal(gatePredicate('customer_writeoffs.created_at'));
   });
});
