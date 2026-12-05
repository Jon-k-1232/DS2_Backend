'use strict';
const {randomUUID}=require('crypto');
const ledger=require('./receipt-ledger'),v=require('./receipt-values');
const ctx=require('../billingEntities/entity-context');
const {ruleError}=require('./ledger-helpers');
async function protect(trx,accountId,paymentId){
 if(!trx.client)return;
 const linked=await trx('ar_applications as a').leftJoin('client_credit_lots as c','c.credit_id','a.credit_id').join('payment_receipts as r',function(){this.on('r.receipt_id',trx.raw('coalesce(a.receipt_id,c.origin_receipt_id)'));}).where({'a.account_id':Number(accountId),'a.compatibility_payment_id':Number(paymentId),'r.source_kind':'manual'}).select('r.receipt_id').first();
 if(linked)throw ruleError(`Receipt #${linked.receipt_id} owns this application. Use its application correction or reverse the complete receipt.`,409,'RECEIPT_APPLICATION_LOCKED');
}
const legacyReversalKey = (id, kind) => `legacy-payment-reversal/${id}/${kind}`;
// A reversed-payment obligation restored from a pending payment's issuance application carries that application's id.
const pendingRestoreKey = (reversalId, applicationId) => `${legacyReversalKey(reversalId, 'legacy_reconstructed')}/${applicationId}`;
const restorationLabel = paymentId => `Reversal of legacy payment #${paymentId} from opening manifest`;
// Older issuances pooled payments that were still pending when the client was converted
// (`issue-pending/<statement>/<obligation>`, oldest debt first), with no payment id of their own. Each
// payment owns its own slice of that application stream: the stamped payments in payment-id order take consecutive slices, so
// which debt a bounce restores never depends on the order the checks bounce in. What the same payment already restored through
// its slice counts only while that restoration is still standing; one cancelled by deleting the NSF is offset and does not count.
// The stream continues past the applications into the statement credit the same issuance created for the excess
// (`issue-pending-credit/<statement>`): a payment's slice beyond the applications is credit, not debt (see reversePendingCredit).
const pendingCreditReason = paymentId => `Reversal of legacy pending payment #${paymentId}`;
const creditUseReason = reversalId => `Credit use reversed after bounced legacy payment (NSF #${reversalId})`;
async function pendingIssuance(trx, base, paymentId) {
   const stamped = (await trx('customer_payments').where({ account_id: base.account_id, payment_id: Number(paymentId) }).first('customer_invoice_id'))?.customer_invoice_id;
   if (!stamped) return { applications: [], credit: null };
   const applications = await trx('ar_applications as a').join('ar_obligations as o', 'o.obligation_id', 'a.obligation_id')
      .where({ 'a.account_id': base.account_id, 'a.customer_id': base.customer_id, 'a.billing_entity_id': base.billing_entity_id, 'a.source_kind': 'legacy_pending_payment', 'a.direction': 1 })
      .where('a.source_key', 'like', `issue-pending/${stamped}/%`)
      .whereNotExists(trx('ar_applications as r').select(trx.raw('1')).whereRaw('r.reversal_of=a.application_id'))
      .select('a.application_id', 'a.amount', 'o.original_invoice_id', trx.raw('o.obligation_date::text AS obligation_date'), trx.raw('o.due_date::text AS due_date'))
      .orderBy([{ column: 'o.obligation_date', nulls: 'last' }, { column: 'a.application_id' }]);
   const peers = await trx('customer_payments')
      .where({ account_id: base.account_id, customer_id: base.customer_id, billing_entity_id: base.billing_entity_id, customer_invoice_id: stamped })
      .where('payment_amount', '<', 0).orderBy('payment_id').select('payment_id', 'payment_amount');
   const mine = peers.findIndex(p => p.payment_id === Number(paymentId));
   const from = mine < 0 ? 0 : peers.slice(0, mine).reduce((n, p) => n + v.cents(-p.payment_amount), 0);
   const to = mine < 0 ? Infinity : from + v.cents(-peers[mine].payment_amount);
   const slices = [];
   let offset = 0;
   for (const application of applications) {
      const size = v.cents(application.amount), start = Math.max(from, offset), end = Math.min(to, offset + size);
      offset += size;
      if (end <= start) continue;
      const restored = await trx('ar_obligations as o')
         .where({ 'o.account_id': base.account_id, 'o.customer_id': base.customer_id, 'o.billing_entity_id': base.billing_entity_id })
         .where('o.source_key', 'like', pendingRestoreKey('%', application.application_id))
         .where('o.derivation_label', restorationLabel(paymentId))
         .whereNotExists(trx('ar_applications as c').select(trx.raw('1')).whereRaw("c.obligation_id=o.obligation_id AND c.source_kind='legacy_reversal_cancellation'"))
         .sum({ amount: 'o.amount' }).first();
      application.remainingCents = end - start - v.cents(restored?.amount || 0, { zero: true });
      slices.push(application);
   }
   const lot = await trx('client_credit_lots').where({ account_id: base.account_id, customer_id: base.customer_id, billing_entity_id: base.billing_entity_id, source_key: `issue-pending-credit/${stamped}` }).first();
   const start = lot ? Math.max(from, offset) : 0, end = lot ? Math.min(to, offset + v.cents(lot.amount)) : 0;
   return { applications: slices.filter(a => a.remainingCents > 0), credit: end > start ? { lot, cents: end - start } : null };
}
const retainedUseKey = reversalId => `retain-use/${reversalId}`;
async function reapplyCredit(trx, base, use, amount, date, sourceKey, reason) {
   const [application] = await trx('ar_applications').insert({
      ...base, obligation_id: use.obligation_id, credit_id: use.credit_id, amount, source_kind: use.source_kind,
      source_key: sourceKey, carrying_invoice_id: use.carrying_invoice_id, effective_date: date, reason
   }).returning('application_id');
   await trx('client_credit_events').insert({
      ...base, credit_id: use.credit_id, amount, direction: -1, kind: 'application',
      application_id: application.application_id, effective_date: date, reason
   });
}
// A bounced pending payment's excess was issued as statement credit. That credit goes away with the check: first undo what later
// statements used from the lot (each use is reversed on its own obligation, which reopens with its original age and its own
// statement), then remove the payment's share of the lot. Returns the cents removed; what cannot be traced (credit already
// transferred or refunded) is left to the caller, so the signed total still reconciles.
async function reversePendingCredit(trx, base, paymentId, reversal, credit, date) {
   const { lot } = credit;
   const scope = { accountId: base.account_id, customerId: base.customer_id, entityId: base.billing_entity_id };
   const when = date < v.day(lot.effective_date) ? v.day(lot.effective_date) : date;
   const standing = await trx('client_credit_events as e')
      .where({ 'e.account_id': base.account_id, 'e.credit_id': lot.credit_id, 'e.kind': 'legacy_pending_reversal', 'e.direction': -1, 'e.reason': pendingCreditReason(paymentId) })
      .whereNotExists(trx('client_credit_events as c').select(trx.raw('1')).whereRaw('c.reversal_of=e.event_id'))
      .sum({ amount: 'e.amount' }).first();
   const need = credit.cents - v.cents(standing?.amount || 0, { zero: true });
   if (need <= 0) return 0;
   let available = v.cents(lot.amount) + (await trx('client_credit_events').where({ account_id: base.account_id, credit_id: lot.credit_id }).select('amount', 'direction'))
      .reduce((n, e) => n + v.cents(e.amount) * e.direction, 0);
   if (available < need) {
      const uses = await trx('ar_applications as a')
         .where({ 'a.account_id': base.account_id, 'a.credit_id': lot.credit_id, 'a.direction': 1 })
         .whereNotExists(trx('ar_applications as r').select(trx.raw('1')).whereRaw('r.reversal_of=a.application_id'))
         .select('a.*').orderBy('a.application_id', 'desc');
      for (const use of uses) {
         if (available >= need) break;
         const useDate = when < v.day(use.effective_date) ? v.day(use.effective_date) : when;
         const consumed = await trx('client_credit_events').where({ account_id: base.account_id, credit_id: lot.credit_id, application_id: use.application_id, direction: -1 }).first();
         const undone = await ledger.reverseApplication(trx, scope, use, { date: useDate, actorId: reversal.created_by_user_id, reason: creditUseReason(reversal.payment_id), compatibility: false });
         await trx('client_credit_events').insert({ ...base, credit_id: lot.credit_id, amount: use.amount, direction: 1, kind: 'application_reversal', application_id: undone.application_id, reversal_of: consumed?.event_id || null, effective_date: useDate, reason: creditUseReason(reversal.payment_id) });
         // The ledger requires a complete reversal. Immediately put the other checks' share back on the same debt.
         const released = Math.min(v.cents(use.amount), need - available);
         const retained = v.cents(use.amount) - released;
         if (retained) await reapplyCredit(trx, base, use, v.dollars(retained), useDate,
            retainedUseKey(undone.application_id), `Credit still funded after NSF #${reversal.payment_id}`);
         available += released;
      }
   }
   const amount = Math.min(need, available);
   if (amount <= 0) return 0;
   await trx('client_credit_events').insert({ ...base, credit_id: lot.credit_id, amount: v.dollars(amount), direction: -1, kind: 'legacy_pending_reversal', effective_date: when, reason: pendingCreditReason(paymentId) });
   return amount;
}

// A rebill releases the original application into a dedicated statement-credit lot.
// Pending sources can also own part of their statement's surplus: the source
// payment less its original issue allocations is exactly its share of the lot.
async function reversePaymentFunding(trx, scope, manifest, paymentId, reversal, existing, carrierId, date) {
   const base = ledger.base(scope);
   let traced = existing.reduce((n, a) => n + v.cents(a.amount), 0);
   const total = v.cents(reversal.payment_amount);
   if (traced === total) return;
   const originals = await trx('ar_applications').where({ ...base, compatibility_payment_id: paymentId, direction: 1 });
   const applicationIds = new Set(originals.map(a => String(a.application_id)));
   const payment = await trx('customer_payments').where({ ...base, payment_id: paymentId }).first('customer_invoice_id');
   const surplusKey = `issue-pending-credit/${payment?.customer_invoice_id}`;
   const lots = await trx('client_credit_lots').where({ ...base, kind: 'statement_credit' })
      .where(q => q.where('source_key', 'like', 'rebill/%/application/%')
         .orWhere({ source_key: surplusKey, derivation_label: require('./receipt-finalize').pendingCreditLabel }));
   for (const lot of lots) {
      let cents;
      if (lot.source_key === surplusKey) {
         const issued = originals.filter(a => a.source_key?.startsWith(`issue-pending/${payment.customer_invoice_id}/`));
         cents = total - issued.reduce((sum, a) => sum + v.cents(a.amount), 0);
         if (!cents) continue;
      } else {
         if (!applicationIds.has(lot.source_key.split('/')[3])) continue;
         cents = v.cents(lot.amount);
      }
      const withdrawn = await reversePendingCredit(trx, base, paymentId, reversal, { lot, cents }, date);
      if (withdrawn !== cents) throw ruleError('Credit from this payment has dependent activity. Reconcile it before reversing the payment.', 409);
      traced += withdrawn;
   }
   if (!traced && manifest.paymentSources?.some(p => p.payment_id === Number(paymentId))) {
      return reopenLegacyPayment(trx, base, manifest, paymentId, reversal, carrierId, date);
   }
   if (traced !== total) {
      throw ruleError('The payment cannot be fully traced to its applications or credit. Reconcile it before posting the reversal.', 409);
   }
}
// Deleting the NSF puts the check back: the credit comes back first, then the uses that its removal undid are applied again.
async function cancelPendingCreditReversal(trx, base, paymentId, reversalId) {
   if (!await trx('client_credit_events').where({ ...base, kind: 'legacy_pending_reversal', reason: pendingCreditReason(paymentId) }).first()) return false;
   const events = await trx('client_credit_events as e')
      .where({ 'e.account_id': base.account_id, 'e.kind': 'legacy_pending_reversal', 'e.direction': -1, 'e.reason': pendingCreditReason(paymentId) })
      .whereNotExists(trx('client_credit_events as c').select(trx.raw('1')).whereRaw('c.reversal_of=e.event_id'))
      .select('e.*').orderBy('e.event_id');
   for (const e of events) {
      await trx('client_credit_events').insert({ ...base, credit_id: e.credit_id, amount: e.amount, direction: 1, kind: 'legacy_pending_reversal_cancel', reversal_of: e.event_id, effective_date: v.day(e.effective_date), reason: `Cancel reversal of legacy pending payment #${paymentId} after deleting NSF #${reversalId}` });
   }
   const undone = await trx('ar_applications as r').join('ar_applications as a', 'a.application_id', 'r.reversal_of')
      .where({ 'r.account_id': base.account_id, 'r.direction': -1, 'r.reason': creditUseReason(reversalId) })
      .whereNotExists(trx('ar_applications as n').select(trx.raw('1')).whereRaw("n.source_key='restore-use/' || r.application_id"))
      .select('r.application_id as reversal_id', 'r.obligation_id', 'r.credit_id', 'r.amount', 'r.carrying_invoice_id', 'r.effective_date', 'a.source_kind').orderBy('r.application_id');
   for (const r of undone) {
      const date = v.day(r.effective_date);
      const kept = await trx('ar_applications').where({ ...base, source_key: retainedUseKey(r.reversal_id) }).first('amount');
      const released = v.cents(r.amount) - (kept ? v.cents(kept.amount) : 0);
      await reapplyCredit(trx, base, r, v.dollars(released), date, `restore-use/${r.reversal_id}`,
         `Restore credit use after deleting NSF #${reversalId}`);
   }
   return events.length > 0 || undone.length > 0;
}
// The opening stored net balances. Only an exact reduction in its manifest
// identifies the original charge. A pending payment's debt returns to the original statement obligation it was applied to,
// keeping its age. Keep any other restored debt in unknown age.
async function reopenLegacyPayment(trx, base, manifest, paymentId, reversal, carrierId, date) {
   const original = manifest.paymentSources?.find(p => p.payment_id === Number(paymentId));
   if (!original || Number(original.payment_amount) >= 0) return;

   const exact = manifest.exactReductions?.find(r => r.paymentId === original.payment_id);
   const invoice = exact && manifest.sources.find(i => i.customer_invoice_id === exact.invoiceId);
   const total = v.cents(reversal.payment_amount);
   const known = invoice ? Math.min(exact.amountCents, total) : 0;
   const pieces = [];
   if (known) pieces.push({
      amount: known, kind: 'legacy_reconstructed', key: legacyReversalKey(reversal.payment_id, 'legacy_reconstructed'),
      invoiceId: invoice.customer_invoice_id, obligationDate: v.day(invoice.invoice_date), dueDate: invoice.due_date ? v.day(invoice.due_date) : null
   });
   let left = total - known;
   if (left && !invoice) {
      const issuance = await pendingIssuance(trx, base, paymentId);
      for (const application of issuance.applications) {
         const amount = Math.min(left, application.remainingCents);
         pieces.push({
            amount, kind: 'legacy_reconstructed', key: pendingRestoreKey(reversal.payment_id, application.application_id),
            invoiceId: application.original_invoice_id, obligationDate: application.obligation_date ? v.day(application.obligation_date) : null,
            dueDate: application.due_date ? v.day(application.due_date) : null
         });
         left -= amount;
         if (!left) break;
      }
      // The rest of the payment was issued as credit, not debt: take that credit back instead of inventing unknown-age debt.
      if (left && issuance.credit) left -= Math.min(left, await reversePendingCredit(trx, base, paymentId, reversal, issuance.credit, date));
   }
   if (left) pieces.push({
      amount: left, kind: 'legacy_unresolved', key: legacyReversalKey(reversal.payment_id, 'legacy_unresolved'),
      invoiceId: null, obligationDate: null, dueDate: null
   });
   for (const piece of pieces) {
      const [obligation] = await trx('ar_obligations').insert({
         ...base, original_invoice_id: piece.invoiceId, source_key: piece.key,
         source_kind: piece.kind, amount: v.dollars(piece.amount), effective_date: date,
         obligation_date: piece.obligationDate, due_date: piece.dueDate,
         derivation_label: restorationLabel(paymentId)
      }).returning('obligation_id');
      await trx('ar_obligation_carriers').insert({
         ...base, obligation_id: obligation.obligation_id, invoice_id: carrierId, effective_date: date
      });
   }
}
async function cancelReopenedObligations(trx, scope, reversalId, paymentId) {
   const base = ledger.base(scope);
   const obligations = await trx('ar_obligations').where(base).where(q => q.whereIn('source_key', [
      legacyReversalKey(reversalId, 'legacy_reconstructed'), legacyReversalKey(reversalId, 'legacy_unresolved')
   ]).orWhere('source_key', 'like', pendingRestoreKey(reversalId, '%')));
   for (const obligation of obligations) {
      const carrier = await trx('ar_obligation_carriers').where({ ...base, obligation_id: obligation.obligation_id })
         .orderBy('carrier_id', 'desc').first();
      // The opening already includes the check. Offset only the NSF's own debt.
      await ledger.application(trx, scope, {
         obligation: { ...obligation, carrying_invoice_id: carrier?.invoice_id },
         amountCents: v.cents(obligation.amount), date: v.day(obligation.effective_date), compatibility: false,
         sourceKind: 'legacy_reversal_cancellation', sourceKey: `cancel/${obligation.source_key}`,
         reason: `Cancel reopened debt after deleting NSF #${reversalId}`
      });
   }
   const credit = paymentId ? await cancelPendingCreditReversal(trx, base, paymentId, reversalId) : false;
   return obligations.length > 0 || credit;
}
const reversalReason=(kind,id)=>`Legacy ${kind} reversal #${id}`;
async function restorePaymentApplications(trx,base,paymentId,reversalId){
 // An NSF can reverse several allocations, each with its own effective date.
 const reversals=await trx('ar_applications as r')
  .join('ar_applications as a','a.application_id','r.reversal_of')
  .where({
   'a.account_id':base.account_id,'a.customer_id':base.customer_id,'a.billing_entity_id':base.billing_entity_id,
   'a.compatibility_payment_id':paymentId,'r.direction':-1,'r.compatibility_payment_id':null,
   'r.reason':reversalReason('payment',reversalId)
  })
  .select('r.*','a.source_kind as original_kind');
 if(!reversals.length)return false;
 await trx('ar_applications').insert(reversals.map(r=>({
  ...base,obligation_id:r.obligation_id,receipt_id:r.receipt_id,credit_id:r.credit_id,amount:r.amount,
  source_kind:r.original_kind,source_key:`restore/${r.application_id}`,compatibility_payment_id:paymentId,
  carrying_invoice_id:r.carrying_invoice_id,effective_date:r.effective_date,reason:`Restore payment after deleting NSF #${reversalId}`
 })));
 return true;
}
function activeApplications(trx, base, key, recordId) {
 return trx('ar_applications').where({...base,[key]:recordId,direction:1})
  .whereNotExists(trx('ar_applications as r').select(trx.raw('1')).whereRaw('r.reversal_of=ar_applications.application_id'));
}
async function reversalTarget(trx, payment, targets) {
 const owner = { account_id: payment.account_id, customer_id: payment.customer_id };
 const invoice = payment.customer_invoice_id && await trx('customer_invoices')
  .where({ ...owner, customer_invoice_id: payment.customer_invoice_id }).first();
 // Undo the snapshot on the chain it actually debited, even if an older version
 // of the allocator assigned one or more of its applications to a different chain.
 const root = invoice?.parent_invoice_id || invoice?.customer_invoice_id;
 const original = targets.find(t => t.parent.customer_invoice_id === root);
 if (original) return original;

 const base = { ...owner, billing_entity_id: ctx.current() || payment.billing_entity_id };
 if (base.billing_entity_id) {
  const apps = await activeApplications(trx, base, 'compatibility_payment_id', payment.payment_id);
  if (apps.length) {
   const carriers = await trx('ar_obligation_carriers').where(base)
    .whereIn('obligation_id', apps.map(a => a.obligation_id)).orderBy('carrier_id');
   const latest = new Map(carriers.map(c => [c.obligation_id, c.invoice_id]));
   const roots = new Set(apps.map(a => latest.get(a.obligation_id) || a.carrying_invoice_id));
   const current = targets.find(t => roots.has(t.parent.customer_invoice_id));
   if (roots.size === 1 && current) return current;
  }
 }
 const absorber = await absorbingTarget(trx, owner, targets, root);
 if (absorber) return absorber;
 throw ruleError('The current statement for this payment cannot be determined from its allocations or invoice. Reconcile the payment before reversing it.',409);
}

async function absorbingTarget(trx, owner, targets, root) {
 if (!root) return;
 const history = await trx('customer_invoices').where(owner)
  .select('customer_invoice_id','parent_invoice_id','invoice_number','invoice_date','created_at','notes');
 const matches = targets.filter(t => carriedRoots(t.parent.customer_invoice_id, history).has(root));
 if (matches.length === 1) return matches[0];
}

// Find the historical chains rolled into this root when no subledger carrier was recorded.
// With independent same-day statements, only their absorption markers establish membership.
function carriedRoots(carrierId, sources = []) {
 const { newestChains } = require('./legacy-obligations');
 const { selectLiveChainTargets } = require('./payment-logic');
 const { absorberNumbers } = require('../invoice/absorptionMarkers');
 const current = selectLiveChainTargets(newestChains(sources));
 const root = current.find(t => t.parent.customer_invoice_id === carrierId);
 if (!root) return new Set();
 if (current.length === 1) return new Set(sources.map(r => r.parent_invoice_id || r.customer_invoice_id));

 const roots = new Set([carrierId]), names = [root.parent.invoice_number];
 const absorbed = new Map();
 for (const row of sources) {
  for (const number of absorberNumbers(row)) {
   if (!absorbed.has(number)) absorbed.set(number, []);
   absorbed.get(number).push(row);
  }
 }
 for (const number of names) {
  for (const row of absorbed.get(number) || []) {
   const id = row.parent_invoice_id || row.customer_invoice_id;
   if (roots.has(id)) continue;
   roots.add(id);
   names.push(row.invoice_number);
  }
 }
 return roots;
}
async function openingManifest(trx, row) {
 const entityId = ctx.current() || row.billing_entity_id;
 if (!trx.client || !entityId) return;
 const derivation = await trx('ar_derivations').where({
  account_id: row.account_id, customer_id: row.customer_id, billing_entity_id: entityId
 }).first('manifest');
 return derivation?.manifest;
}
async function assertOpeningPaymentMutable(trx, payment, derivation) {
 if (Number(payment.payment_amount) >= 0 || payment.customer_invoice_id == null) return;
 const opening = derivation?.manifest ?? await openingManifest(trx, payment);
 // The manifest also lists unbilled payments. Use the link as it stood at conversion.
 const id = Number(payment.payment_id);
 if (opening?.paymentSources?.some(p => Number(p.payment_id) === id && p.customer_invoice_id != null && Number(p.payment_amount) < 0)
     || opening?.exactReductions?.some(r => Number(r.paymentId) === id)) {
  throw ruleError('This payment is part of the conversion opening. Reconcile the opening before changing its amount or date, or deleting it.', 409);
 }
}
async function assertOpeningWriteOffMutable(trx, writeOff) {
 if (writeOff.customer_invoice_id == null) return;
 const opening = await openingManifest(trx, writeOff);
 if (opening?.writeOffSources?.some(w => Number(w.writeoff_id) === Number(writeOff.writeoff_id))) {
  throw ruleError('This write-off is part of the conversion opening. Reconcile the opening before changing its amount or date, or deleting it.', 409);
 }
}
async function sync(trx,kind,row,{removed=false,reverseOf=null,carrierId=null,deletedReversal=null}={}){
 if(!trx.client || !row || (!row.customer_invoice_id && !deletedReversal))return;
 const entityId=ctx.current() || deletedReversal?.billing_entity_id || row.billing_entity_id;if(!entityId)return;
 const scope={accountId:Number(row.account_id),customerId:Number(row.customer_id),entityId:Number(entityId)},base=ledger.base(scope);
 const derivation=await trx('ar_derivations').where(base).first();
 if(!derivation)return;
 if(removed && kind==='payment')await assertOpeningPaymentMutable(trx,row,derivation);
 const key=kind==='payment'?'compatibility_payment_id':'compatibility_writeoff_id',recordId=kind==='payment'?row.payment_id:row.writeoff_id;
 if(deletedReversal){
  const cancelled=await cancelReopenedObligations(trx,scope,deletedReversal.payment_id,recordId);
  const restored=await restorePaymentApplications(trx,base,recordId,deletedReversal.payment_id);
  if(cancelled || restored)return;
 }
 if(!row.customer_invoice_id && !(deletedReversal && carrierId))return;
 const signed=Math.round(Number(kind==='payment'?row.payment_amount:row.writeoff_amount)*100);
 // A pre-subledger NSF has no reversal rows. Allocate from its payment date.
 const date=v.day(deletedReversal?.payment_date ?? (kind==='payment'?row.payment_date:row.writeoff_date));
 const why=reverseOf?reversalReason(kind,recordId):`Legacy ${kind} ${removed?'removal':deletedReversal?'restoration':'application'} #${recordId}`;
 const existing=await activeApplications(trx,base,key,reverseOf || recordId);
 if(!removed && !reverseOf && existing.reduce((n,a)=>n+v.cents(a.amount),0)===-signed &&
    existing.every(a=>v.day(a.effective_date)===date && (!carrierId || a.carrying_invoice_id===carrierId)))return;
 for(const app of existing)await ledger.reverseApplication(trx,scope,app,{date:date<v.day(app.effective_date)?v.day(app.effective_date):date,actorId:row.created_by_user_id,reason:why,compatibility:false});
 if(reverseOf)return reversePaymentFunding(trx,scope,derivation.manifest,reverseOf,row,existing,carrierId,date);
 if(removed)return;
 if(signed>=0)return;
 let left=-signed;
 const state=await ledger.read(trx,scope);
 if(!carrierId){
  const invoice=await trx('customer_invoices').where({account_id:scope.accountId,customer_id:scope.customerId,customer_invoice_id:row.customer_invoice_id}).first();
  carrierId=invoice?.parent_invoice_id || invoice?.customer_invoice_id;
  if(!carrierId)throw ruleError('The statement for this payment or write-off could not be found.',409);
 }
 let openingSources;
 for(const o of state.obligations){
  if((o.carrying_invoice_id || o.original_invoice_id)!==carrierId){
   if(!o.source_key?.startsWith('legacy/') || o.carrying_invoice_id!==o.original_invoice_id)continue;
   openingSources ??= carriedRoots(carrierId,derivation.manifest.sources);
   if(!openingSources.has(o.original_invoice_id))continue;
  }
  const amount=Math.min(left,o.openCents);if(amount<=0)continue;left-=amount;
  await trx('ar_applications').insert({...base,obligation_id:o.obligation_id,amount:v.dollars(amount),source_kind:row.retainer_id?'retainer_draw':`legacy_${kind}`,source_key:`compatibility/${kind}/${recordId}/${randomUUID()}`,[key]:recordId,
   carrying_invoice_id:carrierId || o.carrying_invoice_id || o.original_invoice_id,effective_date:date<v.day(o.effective_date)?v.day(o.effective_date):date,reason:why});
 }
 if(left)throw ruleError('The payment or write-off does not reconcile to the remaining obligations. Refresh Account Audit.',409);
}
module.exports={protect,sync,reversalTarget,absorbingTarget,assertOpeningPaymentMutable,assertOpeningWriteOffMutable};
