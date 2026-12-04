'use strict';
const { databaseFailure } = require('../../../serverResponses/errors');
const { randomUUID, createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');
const dayjs = require('dayjs');
const { id, reason } = require('../../../utils/ledgerAction');
const { ruleError, lockCustomerLedger } = require('../../payments/ledger-helpers');
const { lockAccount } = require('../../billingEntities/entities-service');
const scope = require('../../billingEntities/entity-context');
const entity = require('../../billingEntities/invoice-entity');
const account = require('../../account/account-service');
const recurring = require('../../recurringCustomer/recurring-billing');
const invoices = require('../invoice-service');
const { fetchStatementInputs } = require('../createInvoice/createInvoiceQueries');
const { calculateInvoices } = require('../createInvoice/invoiceCalculations/calculateInvoices');
const { addInvoiceDetails, loadCompanyLogo } = require('../createInvoice/addDetailToInvoice/addInvoiceDetail');
const { createPDFInvoices } = require('../../../utils/createAndSavePDFs');
const { prepareInsertion } = require('../invoiceDataInsertions/dataInsertionOrchestrator');
const { billingDateToday } = require('../billingDate');
const { workPeriod } = require('../workPeriod');
const { loadInternalCustomerIds } = require('../../timesheets/internal-customers');
const { assertNoOpen } = require('./guards');
const { assertNoOpenFlags } = require('../../accountAudit/integrity/integrity-flags');
const { membership, hashes, printable, assertFrozen } = require('./frozen');

function ids(values) {
   if (!Array.isArray(values) || !values.length) throw ruleError('Select at least one record.', 400);
   const result = values.map(id);
   if (new Set(result).size !== result.length) throw ruleError('Duplicate selection.', 400);
   return result.sort((a, b) => a - b);
}
function summary(d) {
   return { draftId: d.draft_id, customerId: d.customer_id, entityId: d.billing_entity_id, status: d.status,
      workThroughDate: dayjs(d.work_through_date).format('YYYY-MM-DD'), total: d.totals.preview.invoiceTotal, invoiceId: d.sent_invoice_id };
}
async function lookup(db, accountId, draftId, entityId, lock = false) {
   const query = db('statement_drafts').where({ account_id: accountId, draft_id: id(draftId) });
   if (entityId != null) query.where('billing_entity_id', entityId);
   if (lock) query.forUpdate();
   const d = await query.first();
   if (!d) throw ruleError('Statement draft not found.', 404);
   return d;
}
async function canIssue(trx, accountId, entityId, customerIds, billingDate, period, recurringMessage) {
   await scope.requireEntity(trx, accountId, entityId);
   const internal = await loadInternalCustomerIds(trx, accountId);
   if (customerIds.some(c => internal.has(c))) throw ruleError('Internal clients cannot be billed.', 409);
   if ((await invoices.getParentsOnDate(trx, accountId, customerIds, billingDate)).length)
      throw ruleError('A selected client already has a statement dated today.', 409);
   await recurring.assertReady(trx, accountId, { billingDate, ...period, entityId, customerIds }, recurringMessage);
}
async function letterhead(db, accountId) {
   const [row] = await account.getAccount(db, accountId);
   return entity.letterhead(db, accountId, row);
}
function selection(customerIds) {
   return Object.fromEntries(customerIds.map(customer_id => [customer_id, { customer_id, showWriteOffs: false }]));
}
function hasActivity(d) {
   return d.invoiceTotal !== 0 || d.transactions.allTransactionRecords.some(t => t.is_transaction_billable) ||
      d.payments.allPaymentRecords.length || d.writeOffs.allWriteOffRecords.length || d.writeOffs.writeOffRecords.length ||
      d.retainers.events.length || d.correctionSummary.length || d.receiptSummary.length;
}

// All write flows take the existing account lock before reading any mutable billing state.
// READ COMMITTED gives reads after a lock wait a fresh view of its preceding holder.
async function create(db, accountId, actor, body) {
   const entityId = id(body.entityId), customerIds = ids(body.customerIds), billingDate = billingDateToday();
   const period = workPeriod(body.workThroughDate, billingDate);
   return scope.run(entityId, () => db.transaction(async trx => {
      await lockAccount(trx, accountId, actor, 'Prepare statement drafts');
      for (const cid of customerIds) await lockCustomerLedger(trx, accountId, cid);
      await assertNoOpen(trx, accountId, entityId, customerIds);
      await canIssue(trx, accountId, entityId, customerIds, billingDate, period,
         'Prepare recurring charges first and resolve any recurring plan review or catch-up.');
      const selected = selection(customerIds);
      const { invoiceQueryData: data, lastWorkThrough } = await fetchStatementInputs(trx, selected, accountId, { billingDate, ...period, freezeHashes: true });
      const priced = calculateInvoices(Object.values(selected), data);
      for (const d of priced) {
         if (!hasActivity(d) || !Number.isFinite(d.invoiceTotal) || d.invoiceTotal < 0) throw Object.assign(ruleError(
            d.invoiceTotal < 0 ? 'Credit statements require explicit credit selection.' : 'Nothing to bill.', 409), { customerIds: [d.customer_id] });
      }
      const head = await letterhead(trx, accountId);
      const details = await addInvoiceDetails(priced, data, selected, head, null, billingDate, { lastWorkThrough });
      const drafts = [];
      for (const d of details) {
         const work = d.transactions.allTransactionRecords, allowList = membership(work);
         const fp = await invoices.getLedgerFingerprint(trx, accountId, [d.customer_id], { ...period, allowList });
         const [saved] = await trx('statement_drafts').insert({
            account_id: accountId, billing_entity_id: entityId, customer_id: d.customer_id, work_through_date: period.workThroughDate,
            transaction_ids: allowList.transactionIds, occurrence_ids: allowList.occurrenceIds, ledger_fingerprint: fp[d.customer_id],
            totals: { preview: printable(d), lines: hashes(work),
               logoKey: typeof head.account_company_logo === 'string' ? head.account_company_logo : null, defaultLogo: head.entity_letterhead.is_default },
            prepared_by_user_id: actor
         }).returning('*');
         drafts.push(summary(saved));
      }
      return drafts;
   }));
}

async function pdf(db, accountId, draftId) {
   const d = await lookup(db, accountId, draftId, scope.current());
   const { preview, logoKey, defaultLogo } = d.totals;
   const [owner] = await account.getAccount(db, accountId);
   const companyLogo = await loadCompanyLogo({ storage_slug: owner.storage_slug,
      account_company_logo: logoKey || (Buffer.isBuffer(owner.account_company_logo) ? owner.account_company_logo : null),
      entity_letterhead: { is_default: defaultLogo } });
   if (createHash('sha256').update(companyLogo).digest('hex') !== preview.logo_sha256) throw ruleError('The approval copy logo has changed.', 409);
   const [file] = await createPDFInvoices([{ ...preview, companyLogo, isApprovalDraft: true }]);
   return file.buffer;
}

async function transition(db, accountId, actor, draftId, status, why) {
   // The draft carries its own business. Approve and discard post no entityId, so the
   // request scope is usually empty; when one is selected it must still match the draft.
   const { billing_entity_id: entityId } = await lookup(db, accountId, draftId, scope.current());
   const patch = status === 'approved' ? { approved_by_user_id: actor, approved_at: db.fn.now() } : { discarded_reason: reason(why) };
   return db.transaction(async trx => {
      await lockAccount(trx, accountId, actor, patch.discarded_reason || 'Approve statement draft');
      const d = await lookup(trx, accountId, draftId, entityId, true);
      if (!['approved','prepared'].includes(d.status)) throw ruleError('Draft is already closed.', 409);
      if (d.status === status) return summary(d);
      const [saved] = await trx('statement_drafts').where({ account_id: accountId, draft_id: d.draft_id }).update({ status, ...patch }).returning('*');
      return summary(saved);
   });
}

// Price from a consistent read, release it, then render and upload. Recheck the
// frozen inputs and the approval copy under the same locks as the ledger write.
async function stageSend(db, d, actor, billingDate) {
   const { customer_id: cid, billing_entity_id: entityId, account_id: accountId } = d;
   const period = { ...workPeriod(dayjs(d.work_through_date).format('YYYY-MM-DD'), billingDate),
      allowList: { transactionIds: d.transaction_ids, occurrenceIds: d.occurrence_ids } };
   const selected = selection([cid]);
   async function read(trx) {
      const { invoiceQueryData: data, lastWorkThrough } = await fetchStatementInputs(trx, selected, accountId, { ...period, freezeHashes: true });
      const fp = await invoices.getLedgerFingerprint(trx, accountId, [cid], period);
      assertFrozen(d, data.customerTransactions[cid] || [], fp[cid]);
      return { data, lastWorkThrough, head: await letterhead(trx, accountId), fp };
   }
   const stale = () => Object.assign(ruleError('Statement details changed. Prepare the draft again.', 409),
      { changed: [{ category: 'statement details' }] });
   // Domino guard: an open integrity flag for this client+business refuses the send (409).
   await assertNoOpenFlags(db, accountId, [cid], entityId);
   async function checkedDetails({ data, lastWorkThrough, head }, companyLogo) {
      const details = await addInvoiceDetails(calculateInvoices(Object.values(selected), data), data, selected, head, null,
         billingDate, { lastWorkThrough, companyLogo });
      const current = printable(details[0]);
      const expected = { ...d.totals.preview, billingDate, dueDate: current.dueDate, invoiceNumber: current.invoiceNumber };
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(current)), expected)) throw stale();
      return details;
   }
   const snapshot = await db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const runStartedAt = (await trx.raw('SELECT now()::timestamp::text AS ts')).rows[0].ts;
      return { ...await read(trx), runStartedAt };
   });
   const details = await checkedDetails(snapshot);
   const files = await createPDFInvoices(details);
   const commit = await prepareInsertion(details, snapshot.head, files, actor, {
      billingDate, period, draftId: d.draft_id, runStartedAt: snapshot.runStartedAt, ledgerFingerprint: snapshot.fp
   });
   return async trx => {
      await lockCustomerLedger(trx, accountId, cid);
      await canIssue(trx, accountId, entityId, [cid], billingDate, period);
      await assertNoOpenFlags(trx, accountId, [cid], entityId);
      const live = await read(trx);
      // The image bytes used for this PDF were verified outside the write transaction.
      const logoSource = h => [h.storage_slug, h.account_company_logo, h.entity_letterhead?.is_default, h.entity_letterhead?.logo_sha256];
      if (!isDeepStrictEqual(logoSource(live.head), logoSource(snapshot.head))) throw stale();
      await checkedDetails(live, details[0].companyLogo);
      const [parent] = await commit(trx);
      const [saved] = await trx('statement_drafts').where({ draft_id: d.draft_id, account_id: accountId })
         .update({ status: 'sent', sent_invoice_id: parent.customer_invoice_id }).returning('*');
      return summary(saved);
   };
}

function refusal(d, err) {
   if (err.statusCode !== 409 && err.code !== 'P0409' &&
       !/changed while|another run|another billing run|Nothing was finalized/.test(err.message)) throw err;
   const failure = databaseFailure(err);
   if (failure) console.error(err);
   return { draftId: d.draft_id, customerId: d.customer_id, status: 'refused', message: failure?.message || err.message, changed: err.changed || [] };
}

async function sendOne(db, d, actor, billingDate, identity, inputHash) {
   const item = { ...identity, operation: identity.operation + '/' + d.draft_id };
   const previous = await db('financial_requests').where(item).first();

   let commit, result;
   if (!previous && ['prepared', 'approved'].includes(d.status)) {
      try { commit = await stageSend(db, d, actor, billingDate); }
      catch (err) { result = refusal(d, err); }
   }
   return db.transaction(async trx => {
      await lockAccount(trx, d.account_id, actor, 'Send statement draft');
      const locked = await lookup(trx, d.account_id, d.draft_id, d.billing_entity_id, true);
      const prior = await trx('financial_requests').where(item).first();
      if (prior) return prior.response;
      if (locked.status === 'sent') result = summary(locked);
      else if (locked.status === 'discarded') result = refusal(d, ruleError('Draft was discarded.', 409));
      else if (commit) {
         try { result = await trx.transaction(commit); }
         catch (err) { result = refusal(d, err); }
      }
      await trx('financial_requests').insert({ ...item, request_id: randomUUID(), customer_id: d.customer_id,
         input_hash: inputHash, response: result });
      return result;
   });
}

async function send(db, accountId, actor, values, key) {
   // The UI posts no business selection, so the request scope is usually empty and each draft
   // supplies its own. When one is selected, every draft must still belong to it.
   const selected = scope.current(), entityId = selected == null ? null : id(selected), draftIds = ids(values);
   if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key || ''))
      throw ruleError('A UUID Idempotency-Key is required.', 400);
   const inputHash = createHash('sha256').update(JSON.stringify(draftIds)).digest('hex');
   const identity = { account_id: accountId, operation: 'statement_draft_send', idempotency_key: key };
   // financial_requests is append-only. Reserve the selection before doing any
   // work, then store each outcome atomically with its issuance (or refusal).
   const request = await db.transaction(async trx => {
      await lockAccount(trx, accountId, actor, 'Send statement drafts');
      const locking = trx('statement_drafts').where({ account_id: accountId }).whereIn('draft_id', draftIds);
      if (entityId != null) locking.where('billing_entity_id', entityId);
      const rows = await locking.forUpdate().select('draft_id', 'customer_id', 'billing_entity_id');
      if (rows.length !== draftIds.length) throw ruleError('Statement draft not found.', 404);
      // The business each draft belonged to when reserved; later reads must still match it.
      const reserved = new Map(rows.map(r => [r.draft_id, r.billing_entity_id]));
      const prior = await trx('financial_requests').where(identity).first();
      if (prior) {
         if (prior.input_hash !== inputHash) throw ruleError('Idempotency-Key already used for a different selection.', 409);
         return { ...prior.response, reserved };
      }
      const response = { draftIds };
      await trx('financial_requests').insert({ ...identity, request_id: randomUUID(), customer_id: rows.length === 1 ? rows[0].customer_id : 0,
         input_hash: inputHash, response });
      return { ...response, reserved };
   });
   const results = request.drafts || []; // Completed responses recorded before per-draft commits.
   if (!request.drafts) {
      const billingDate = billingDateToday();
      for (const draftId of draftIds) {
         const d = await lookup(db, accountId, draftId, request.reserved.get(draftId));
         // Issuance (numbering, fingerprint, receipts, open-draft and flag guards) reads the request
         // scope, so run each draft in its own business, as create() did when it froze the draft.
         results.push(await scope.run(d.billing_entity_id, () => sendOne(db, d, actor, billingDate, identity, inputHash)));
      }
   }
   return { status: results.some(r => r.status === 'sent') ? 200 : 409, drafts: results };
}
// Open drafts (prepared or approved) for one business, oldest first, so the page can
// show every draft waiting for approval with its frozen total, cutoff and status,
// whether or not the client is still in the Create invoices list. Bounded: at most
// one open draft per client and business (partial unique index, migration 053).
async function listOpen(db, accountId, entityValue) {
   // An inactive business can still have drafts waiting; list them.
   const { billing_entity_id: entityId } = await scope.requireEntity(db, accountId, entityValue, { active: false });
   const rows = await db('statement_drafts').where({ account_id: accountId, billing_entity_id: entityId })
      .whereIn('status', ['prepared', 'approved']).orderBy('draft_id')
      .select('draft_id', 'customer_id', 'billing_entity_id', 'status', 'work_through_date', 'totals', 'sent_invoice_id',
         'prepared_at', 'approved_at');
   return rows.map(d => ({ ...summary(d), preparedAt: d.prepared_at, approvedAt: d.approved_at || null }));
}

module.exports = { create, pdf, transition, send, listOpen };
