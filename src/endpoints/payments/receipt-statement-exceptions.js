'use strict';
const invoices = require('../invoice/invoice-service');
const { historyEvent } = require('../invoice/sentInvoiceLocks');
const ctx = require('../billingEntities/entity-context');
const { ruleError } = require('./ledger-helpers');

async function creditedPayments(trx, issue, payments) {
   // Hydrated legacy issues only have locked snapshots. For ordinary receipt
   // applications, replay the billing engine's lower boundary on the locked
   // payment rows in Postgres (timestamps can differ by a microsecond).
   let records = issue.payment_records;
   if (!records) {
      const members = await trx('invoice_statement_members').where({ account_id: issue.account_id,
         invoice_id: issue.invoice_id, table_name: 'customer_payments' }).whereIn('record_id', payments.map(p => p.payment_id)).select('record_id');
      const markers = await invoices.getLastInvoiceMarkersByCustomerID(trx, issue.account_id, [issue.customer_id], issue);
      const locked = trx('customer_payments').where({ account_id: issue.account_id }).whereIn('payment_id', members.map(m => m.record_id));
      records = await invoices.applyLastBillGate(locked, 'customer_payments.created_at', markers[issue.customer_id]).select('payment_id');
   }
   const listed = new Set(records.map(p => Number(p.payment_id)));
   // Finalize creates held-credit payments on this parent after pricing the PDF.
   return payments.filter(p => listed.has(p.payment_id) ||
      (p.form_of_payment === 'Receipt credit' && p.customer_invoice_id === issue.invoice_id));
}

async function creditedStatements(trx, scope, receiptId, apps, reversalEventId) {
   const statements = new Map();
   for (const entityId of new Set(apps.map(a => a.billing_entity_id))) {
      const ids = apps.filter(a => a.billing_entity_id === entityId).map(a => a.compatibility_payment_id).filter(Boolean);
      if (!ids.length) continue;
      await ctx.run(entityId, async () => {
         const owner = { account_id: scope.accountId, customer_id: scope.customerId, billing_entity_id: entityId };
         const payments = await trx('customer_payments').where(owner).whereIn('payment_id', ids)
            .select('payment_id', 'payment_amount', 'retainer_id', 'form_of_payment', 'customer_invoice_id');
         const issues = trx('invoice_issues').where(owner).orderBy('invoice_id')
            .where('issued_at', '>=', trx('public.payment_receipts').select('created_at').where({ account_id: scope.accountId, receipt_id: receiptId }))
            .select('account_id', 'customer_id', 'invoice_id', 'billing_entity_id',
               trx.raw("coalesce(payload #> '{payments,allPaymentRecords}', payload #> '{payments,paymentRecords}') AS payment_records"));
         if (reversalEventId) issues.where('issued_at', '<=', trx('public.receipt_events').select('created_at')
            .where({ account_id: scope.accountId, event_id: reversalEventId }));
         for (const issue of await issues) {
            const credited = await creditedPayments(trx, issue, payments);
            if (credited.length) statements.set(issue.invoice_id, { issue, payments: credited });
         }
      });
   }
   return statements;
}

// Recheck at reversal under the customer lock: a statement can be issued
// after the flag. Older flags also linked cumulative lock members. Preserve
// their selections and history when replacing an incorrect exception.
async function linkStatements(trx, scope, { receiptId, actor, reason, apps, previous = [], reversals, reversalEventId, action }) {
   const statements = await creditedStatements(trx, scope, receiptId, apps, reversalEventId);
   const links = new Map();
   const reversalByApp = new Map((reversals || []).map(a => [a.reversal_of, a.compatibility_payment_id]));
   const reversalByPayment = new Map(apps.map(a => [a.compatibility_payment_id, reversalByApp.get(a.application_id)]));
   for (const link of previous) {
      const where = { account_id: scope.accountId, invoice_id: link.invoiceId, exception_id: link.exceptionId };
      const exception = await trx('invoice_exceptions').where(where).first('state');
      if (!exception || exception.state === 'cancelled') continue;
      const active = ['flagged', 'reversed'].includes(exception.state);
      const ids = new Set(statements.get(link.invoiceId)?.payments.map(p => p.payment_id));
      if (!active && !ids.size) continue;
      const selected = await trx('invoice_exception_payments').where(where);
      const matches = ids.size > 0 && selected.length === ids.size && selected.every(p => ids.has(p.payment_id));
      const reversed = matches && selected.every(p => p.reversal_id && p.reversal_id === reversalByPayment.get(p.payment_id));
      if (!active) {
         // The invoice route may already have finished this correction. Only
         // count it as done if its evidence satisfies the receipt's request.
         if (!reversed || exception.state !== `resolved_${action}` ||
               (action === 'revision' && !await trx('invoice_revisions').where(where).first('revision'))) {
            throw ruleError(`Reconcile the existing resolution on statement #${link.invoiceId} before resolving this receipt.`, 409);
         }
         statements.delete(link.invoiceId);
         continue;
      }
      if (matches) {
         links.set(link.invoiceId, { exceptionId: link.exceptionId, reversed: exception.state === 'reversed' && reversed });
         continue;
      }
      const cancelled = await trx('invoice_exceptions').where(where).whereIn('state', ['flagged', 'reversed']).update({ state: 'cancelled' });
      if (cancelled) await historyEvent(trx, where, actor, 'exception_cancelled', { receipt_id: receiptId,
         reason: 'Superseded receipt selection after verifying the payments credited at issuance.' }, link.exceptionId);
   }
   const result = [];
   for (const { issue, payments } of statements.values()) {
      const existing = links.get(issue.invoice_id);
      let exceptionId = existing?.exceptionId;
      if (!exceptionId) {
         const exception = await require('../invoice/invoiceExceptions').recordFlag(trx, issue, actor, reason, payments);
         exceptionId = exception.exception_id;
      }
      if (reversals && !existing?.reversed) {
         const reversalIds = [];
         for (const payment of payments) {
            const reversalId = reversalByPayment.get(payment.payment_id);
            if (!reversalId) throw ruleError('The credited payment has no matching receipt reversal.', 409);
            await trx('invoice_exception_payments').where({ account_id: scope.accountId, exception_id: exceptionId,
               payment_id: payment.payment_id }).update({ reversal_id: reversalId });
            reversalIds.push(reversalId);
         }
         await trx('invoice_exceptions').where({ account_id: scope.accountId, exception_id: exceptionId }).update({ state: 'reversed' });
         await historyEvent(trx, issue, actor, 'exception_reversed', { receipt_id: receiptId, reason, reversal_ids: reversalIds }, exceptionId);
      }
      result.push({ invoiceId: issue.invoice_id, entityId: issue.billing_entity_id, exceptionId });
   }
   return result;
}
module.exports = { linkStatements };
