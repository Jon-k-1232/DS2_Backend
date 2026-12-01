'use strict';
// Helpers shared by the scenario-A2-* reproduction specs (audit2 engine / locks / three views).
// Everything is account 9001 (see ./_a2-fixture). ./_a2-fixture is required first: it runs the scenario environment guard.
const { ACCOUNT, ACTOR, ok, money } = require('./_a2-fixture');
const ctx = require('../../src/endpoints/billingEntities/entity-context');
const { fetchInitialQueryItems } = require('../../src/endpoints/invoice/createInvoice/createInvoiceQueries');
const { calculateInvoices } = require('../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');
const auditSvc = require('../../src/endpoints/accountAudit/account-audit-service');
const { auditCustomerLedger } = require('../../src/endpoints/accountAudit/account-audit-logic');
const ar = require('../../src/endpoints/accountsReceivable/accounts-receivable-service');

/**
 * Engine (Create Invoice), Account Audit and Accounts Receivable for one client in one business,
 * computed in-process exactly as scenario-H1's totals() does. `next` is the next-statement total,
 * `billed` the carried-forward billed balance. AR failures are reported (v.ar.error), not thrown, so a spec can
 * assert the engine and the audit first; every spec that compares AR must assert v.ar.error is undefined.
 * `period` = { billingDate, workThroughDate } applies the same cutoff to the engine and the audit.
 */
async function threeViews(s, entityId, c, period = {}) {
   return ctx.run(entityId, async () => {
      const options = period.billingDate || period.workThroughDate ? { ...period } : {};
      const data = await fetchInitialQueryItems(s.db, { [c.id]: { customer_id: c.id } }, ACCOUNT, options);
      const inv = calculateInvoices([{ customer_id: c.id }], data)[0];
      const [customer, invoices, payments, writeoffs, transactions, retainers, retainerEvents] = await Promise.all([
         auditSvc.getCustomer(s.db, ACCOUNT, c.id), auditSvc.getInvoices(s.db, ACCOUNT, c.id), auditSvc.getPayments(s.db, ACCOUNT, c.id),
         auditSvc.getWriteoffs(s.db, ACCOUNT, c.id), auditSvc.getTransactions(s.db, ACCOUNT, c.id), auditSvc.getRetainers(s.db, ACCOUNT, c.id),
         auditSvc.getRetainerEvents(s.db, ACCOUNT, c.id)
      ]);
      const audit = auditCustomerLedger({ customer, invoices, payments, writeoffs, transactions, retainers, retainerEvents, ...options });
      let arView;
      try {
         const rows = (await ar.getAging(s.db, ACCOUNT, { limit: 1000 })).rows.filter(r => r.customer_id === c.id);
         arView = { total: money(rows.reduce((n, r) => n + Number(r.total_outstanding), 0)) };
      } catch (error) {
         arView = { error: `${error.statusCode || ''} ${error.message}`.trim() };
      }
      return {
         engine: { next: money(inv.invoiceTotal), billed: money(inv.outstandingInvoices.outstandingInvoiceTotal) },
         audit: { next: money(audit.totals.audit_balance), billed: money(audit.totals.outstanding_invoices) },
         ar: arView
      };
   });
}

/** A second, non-default business created through the real route (as business-deactivation-guards does). */
async function business(s, prefix, name) {
   const result = ok(await s.post('/billing-entities', {
      name, legal_name: `${name} LLC`, invoice_prefix: prefix, is_default: false, reason: 'Create business for audit2 reproduction'
   }));
   return result.entity.billing_entity_id;
}

/** A legacy-shaped parent statement row inserted directly (no artifact, so it is not a sent/locked statement). */
function insertParent(s, c, entityId, { number, date, remaining, notes = null, createdAt, paid = false }) {
   return s.db('customer_invoices').insert({
      account_id: ACCOUNT, customer_id: c.id, customer_info_id: c.info.customer_info_id, billing_entity_id: entityId,
      invoice_number: number, invoice_date: date, due_date: date, beginning_balance: 0, total_charges: remaining,
      total_payments: 0, total_write_offs: 0, total_retainers: 0, total_amount_due: remaining,
      remaining_balance_on_invoice: remaining, is_invoice_paid_in_full: paid, created_by_user_id: ACTOR, notes,
      ...(createdAt ? { created_at: createdAt } : {})
   }).returning('*').then(rows => rows[0]);
}

module.exports = { threeViews, business, insertParent, money };
