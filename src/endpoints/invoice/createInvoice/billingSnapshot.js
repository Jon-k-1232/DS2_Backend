const invoiceService = require('../invoice-service');
const accountService = require('../../account/account-service');
const { fetchStatementInputs } = require('./createInvoiceQueries');

/**
 * Read everything a billing run needs in ONE consistent database snapshot.
 *
 * Finalize used to read the ledger fingerprint and then, in separate
 * statements, the payments / write-offs / retainers / transactions it prices.
 * A payment edited between those reads ($100 → $50) and restored before the
 * commit ($50 → $100) left the fingerprint and the timestamp guard satisfied
 * while the calculation had priced the intermediate $50 — the statement
 * persisted $450 on a $400 debt. Reading the fingerprint AND the pricing inputs
 * inside a single REPEATABLE READ transaction pins them to the same instant:
 * whatever state the calculation saw is exactly the state the fingerprint
 * describes, so the recheck under the finalize lock (dataInsertionOrchestrator)
 * refuses the commit whenever the ledger differs from what was priced.
 *
 * `runStartedAt` is the snapshot's transaction start (`now()` inside REPEATABLE
 * READ), taken from the database clock as a plain timestamp so it round-trips
 * exactly against the `created_at` columns.
 *
 * `hooks.afterFingerprint` exists for tests only: it runs between the
 * fingerprint read and the pricing reads so a spec can mutate the ledger from
 * another connection and prove the pricing reads still match the fingerprint.
 */
const readBillingSnapshot = async (db, { accountID, invoicesToCreateMap, billingDate = require('../billingDate').billingDateToday(), period = { workThroughDate: billingDate }, guardOpen = false, hooks = {} }) => {
   const customerIDs = Object.keys(invoicesToCreateMap).map(Number);
   return db.transaction(async readTrx => {
      // Must be the first statement of the transaction.
      await readTrx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // As TEXT: node-postgres would parse a timestamp into a millisecond Date,
      // and a payment written 800µs before the snapshot then compared as "after"
      // it (a needless "ledger changed" refusal). The text form keeps the
      // microseconds and Postgres casts it back exactly in `created_at > ?`.
      const runStartedAt = (await readTrx.raw('SELECT now()::timestamp::text AS ts')).rows[0].ts;
      if (guardOpen) {
         const entityId = require('../../billingEntities/entity-context').current();
         await require('../statementDrafts/guards').assertNoOpen(readTrx, accountID, entityId, customerIDs);
         // Domino guard, read from the SAME snapshot that prices this run: a flag committed after the
         // request's first lookup but before this point is seen here, and one committed later is not
         // part of the ledger state being exported or issued (finalize re-checks under its own lock).
         await require('../../accountAudit/integrity/integrity-flags').assertNoOpenFlags(readTrx, accountID, customerIDs, entityId);
      }
      const ledgerFingerprint = await invoiceService.getLedgerFingerprint(readTrx, accountID, customerIDs, period);
      if (hooks.afterFingerprint) await hooks.afterFingerprint();
      let [accountBillingInformation] = await accountService.getAccount(readTrx, accountID);
      accountBillingInformation = await require('../../billingEntities/invoice-entity').letterhead(readTrx, accountID, accountBillingInformation);
      const inputs = await fetchStatementInputs(readTrx, invoicesToCreateMap, accountID, { billingDate, ...period });
      return { runStartedAt, ledgerFingerprint, accountBillingInformation, ...inputs };
   });
};

module.exports = { readBillingSnapshot };
