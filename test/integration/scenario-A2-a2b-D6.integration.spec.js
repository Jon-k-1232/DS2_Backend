'use strict';
const { randomUUID } = require('crypto');
const { A2Scenario, ACCOUNT, JOB_TYPE, today, expect, ok } = require('./_a2-fixture');

// a2b-D6 has two claims; they get separate verdicts.
//
// (1) "business 2 is locked by a business 1 statement" - FALSE, no test. ds2_guard_sent_record was replaced by migration 029,
// which only compares invoice_issues rows whose effective business equals the inserted row's effective business
// (029.entity_integrity_cutover.sql:160-163, ds2_effective_entity on both sides), so a business-1 statement cannot lock a
// business-2 insert. The finalize ledger check (dataInsertionOrchestrator.js:184-187) reads through the entity-scoped
// views (028.billing_entities.sql:162), and the account advisory lock taken at the first statement of every transaction
// (auditContext.js:36-39) serializes the two commits. The 023 line the audit cites is the superseded trigger.
//
// (2) "in void-and-rebill the replacement parent's created_at is earlier than the void snapshot" - PLAUSIBLE, tested here.
// The void snapshot is inserted with created_at = clock_timestamp() (corrections-service.js:62, ledgerNow,
// ledger-helpers.js:30). The replacement parent is inserted afterwards by void-rebill.js:156-157 from newInvoiceObject
// (dataInsertionOrchestrator.js:272-318), which never sets created_at, so it takes the column default now(), the START of
// the transaction (schema-snapshot-2026-09-22.sql: created_at ... DEFAULT now()). The replacement is therefore stamped
// earlier than a row written before it in the same transaction. Statement ordering and the "created after the newest
// parent" markers (invoice-service.js:13-20, :251-258) read created_at, so a replacement must not sort before the void
// snapshot that preceded it. Expected: the replacement parent's stored created_at is later than the void snapshot's.
// The two stored timestamps are compared inside PostgreSQL. Account 9001 only.
describe('A2 a2b-D6 void-and-rebill statement ordering', function () {
   this.timeout(180000);
   let s, e, c, original;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      c = await s.customer('A2 D6 void and rebill');
      await s.work(c, await s.job(c, JOB_TYPE), 100, { entityId: e });
      await s.finalize([c], { entityId: e });
      original = await s.newestParent(c, e);
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D6 a real void-and-rebill stores the replacement statement later than the void snapshot written before it', async () => {
      expect(Number(original.remaining_balance_on_invoice), 'precondition: one $100 statement').to.equal(100);
      const body = { entityId: e, replacementEntityId: e, reason: 'Correct invoice charges', date: today(), lines: [{ description: 'Corrected professional services', amount: 120 }] };
      const route = `/invoices/${original.customer_invoice_id}/void-rebill`;
      const preview = ok(await s.req('post', `${route}/preview`, body));
      const done = ok(await s.req('post', route, { ...body, previewFingerprint: preview.previewFingerprint }).set('Idempotency-Key', randomUUID()));
      const replacementId = done.replacement.customer_invoice_id;

      // Identify the void snapshot through correction_postings.snapshot_id (the row corrections-service.post inserted).
      const postings = await s.db('correction_postings').where({ account_id: ACCOUNT, kind: 'invoice_void', source_id: done.void.void_id });
      expect(postings, 'precondition: one void posting for the committed void').to.have.lengthOf(1);
      const snapshotId = postings[0].snapshot_id;
      const snapshot = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: snapshotId }).first();
      expect(snapshot.parent_invoice_id, 'precondition: the snapshot is a child row of the original statement').to.equal(original.customer_invoice_id);
      expect(snapshot.notes, 'precondition: the snapshot is the void snapshot').to.match(/^invoice_void #/);
      const replacement = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: replacementId }).first();
      expect(replacement.parent_invoice_id, 'precondition: the replacement is a new parent statement').to.equal(null);
      expect(replacementId, 'precondition: the replacement was inserted after the snapshot').to.be.above(snapshotId);
      expect(await s.db('rebill_links').where({ account_id: ACCOUNT, void_id: done.void.void_id, replacement_invoice_id: replacementId }), 'precondition: the rebill link exists').to.have.lengthOf(1);

      const stamps = (await s.db.raw(
         'SELECT v.created_at::text AS void_at, r.created_at::text AS replacement_at, (r.created_at > v.created_at) AS replacement_is_later FROM customer_invoices v, customer_invoices r WHERE v.account_id = ? AND v.customer_invoice_id = ? AND r.account_id = ? AND r.customer_invoice_id = ?',
         [ACCOUNT, snapshotId, ACCOUNT, replacementId])).rows[0];
      expect(stamps.replacement_is_later, `replacement created_at ${stamps.replacement_at} must be later than the void snapshot's ${stamps.void_at}`).to.equal(true);
   });
});
