const { expect } = require('chai');
const knex = require('knex')({ client: 'pg' });
const invoiceService = require('../../../src/endpoints/invoice/invoice-service');

// The statement gate for payments and write-offs (applyLastBillGate).
describe('statement gate marker', () => {
   const sql = marker => invoiceService.applyLastBillGate(knex('customer_writeoffs'), 'customer_writeoffs.created_at', marker).toSQL();

   it('a marker with a creation time compares inside Postgres against the parent row', () => {
      const q = sql({ customer_invoice_id: 9, created_at: new Date('2026-11-01T10:00:00Z'), invoice_date: '2026-11-01' });
      expect(q.sql).to.include('> (SELECT ci_marker.created_at FROM customer_invoices ci_marker WHERE ci_marker.customer_invoice_id = ?)');
      expect(q.bindings).to.deep.equal([9]);
   });

   it('a marker row without a creation time falls back to its statement date, never binding the object', () => {
      const q = sql({ customer_invoice_id: 9, created_at: null, invoice_date: '2026-11-01' });
      expect(q.sql).to.include('>= ?');
      expect(q.bindings).to.deep.equal(['2026-11-01']);
   });

   it('no marker leaves the query unrestricted; a plain date keeps the legacy gate', () => {
      expect(sql(null).bindings).to.deep.equal([]);
      expect(sql('2026-10-31').bindings).to.deep.equal(['2026-10-31']);
   });
});
