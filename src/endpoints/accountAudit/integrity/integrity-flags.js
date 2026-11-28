'use strict';
// Flag lifecycle for the domino guard: open -> refuse finalize -> acknowledge -> re-open on the next failure.
// A "re-open" is a NEW open row: the partial unique index allows one open flag per
// (account, business, client, code), and resolved rows stay as history.
const { ruleError } = require('../../payments/ledger-helpers');
const { id, text } = require('../../../utils/ledgerAction');
const { setReason } = require('../../../utils/auditContext');

const TABLE = 'client_integrity_flags';
const MESSAGE = code => `Integrity check failed: ${code}. Open Explain this account to fix, or an admin can acknowledge with a reason.`;
const missingTable = err => err && (err.code === '42P01' || /client_integrity_flags/.test(err.message || '') && /does not exist/.test(err.message || ''));

// Every flag write is one transaction that takes the ACCOUNT audit lock first (the lock the audit trigger
// and every financial writer take), and only then the customer row lock. Taking them the other way round
// (customer, then the trigger's account lock) deadlocks against a concurrent save. The lock is explicit
// here because a system job (the nightly check) has no request user for utils/auditContext to take it from.
const write = (db, accountId, reason, fn) => db.transaction(async trx => {
   await trx.raw('SELECT pg_advisory_xact_lock(260026, ?::integer)', [Number(accountId)]);
   await setReason(trx, reason);
   return fn(trx);
});

/**
 * The ledger version a check's result depends on: the newest audit event of the whole ACCOUNT, not counting
 * the flags' own audit rows nor non-row actions (opening a PDF). It is account-wide on purpose: a check also
 * reads shared rows that carry no customer id (a job category's owning business, billing rules, job types),
 * and a change to any of them can turn a clean result bad. Every audited write takes the account audit lock
 * (260026) in its capture trigger until commit, so under that lock this number is final, and events for one
 * account are numbered in commit order. Read as text (bigint). null when it cannot be told (no rows result).
 */
async function ledgerVersion(db, accountId) {
   // Reads audit_account_chain (account_id, event_id) backwards; flag rows and actions are the only ones skipped.
   const result = await db.raw(`SELECT COALESCE((SELECT max(event_id) FROM public.audit_events
         WHERE account_id=? AND entity NOT IN ('client_integrity_flags','audit_actions')),0)::text AS version`,
   [Number(accountId)]);
   const row = result && Array.isArray(result.rows) ? result.rows[0] : null;
   return row && row.version != null ? String(row.version) : null;
}

/** Open flags for the listed clients (optionally one business). Tolerates a database without migration 054. */
async function listOpen(db, accountId, customerIds, entityId = null) {
   const ids = [...new Set((customerIds || []).map(Number))].filter(Number.isInteger);
   if (!ids.length) return [];
   const read = conn => {
      const query = conn(TABLE).where({ account_id: Number(accountId) }).whereIn('customer_id', ids).whereNull('resolved_at').orderBy('flag_id');
      if (entityId != null) query.where('billing_entity_id', Number(entityId));
      return query;
   };
   try {
      // Inside a transaction a missing table would abort it; a savepoint keeps the caller usable.
      return await (db.isTransaction ? db.transaction(sp => read(sp)) : read(db));
   } catch (err) {
      if (missingTable(err)) return [];
      throw err;
   }
}

/** Clients of the account with any open flag (the nightly sweep visits them whether active or not). Tolerates a database without migration 054. */
async function openCustomers(db, accountId) {
   try {
      const rows = await db(TABLE).where({ account_id: Number(accountId) }).whereNull('resolved_at').select('customer_id');
      return [...new Set(rows.map(r => Number(r.customer_id)))];
   } catch (err) {
      if (missingTable(err)) return [];
      throw err;
   }
}

/** Businesses where this client has an open flag. A check must keep visiting them even when the offending rows are gone. */
async function openScopes(db, accountId, customerId) {
   return [...new Set((await listOpen(db, accountId, [customerId])).map(f => Number(f.billing_entity_id)))];
}

/**
 * Refuse (409) when any listed client+business has an open flag. Used by finalize, CSV and draft send.
 * Inside the finalize / send write transaction call it AFTER the customer rows are locked: flag creation
 * (applyResults) takes the same row lock, so a flag committed while the statement was being priced is
 * seen here, and a flag that races the issuance waits for it and is raised by the check that follows.
 */
async function assertNoOpenFlags(db, accountId, customerIds, entityId = null) {
   const open = await listOpen(db, accountId, customerIds, entityId);
   if (!open.length) return;
   throw Object.assign(ruleError(MESSAGE(open[0].code), 409, 'INTEGRITY_FLAG_OPEN'),
      { customerIds: [...new Set(open.map(f => Number(f.customer_id)))], flagCodes: [...new Set(open.map(f => f.code))] });
}

/**
 * Apply one check's outcome for a client+business:
 *   - every failure with no open flag gets a new open flag (an acknowledged flag re-opens here);
 *   - an open flag whose code passed this time is cleared by the system, so fixing the data unblocks billing.
 * `failures` is [{ code, detail }]; `checked` lists the codes this run evaluated.
 *
 * `version` is the ledger version the evaluation's snapshot saw (ledgerVersion). It is compared again under
 * the account audit lock and the customer lock: when any audited write of the account (a ledger row, or a shared
 * input such as a job category's owning business) committed after the snapshot, the
 * result is stale and NOTHING is written (`stale: true`), so an older clean result can never clear a flag a
 * newer write deserves, nor an older bad one open a flag the books no longer earn. The caller re-evaluates.
 */
async function applyResults(db, { accountId, entityId, customerId, failures, checked, version = null }) {
   const created = [], cleared = [];
   let stale = false;
   await write(db, accountId, 'Domino guard: integrity check result', async trx => {
      // The same row lock every ledger writer and the finalize take (FOR NO KEY UPDATE on the customer).
      // Taken directly, not through lockCustomerLedger, so recording a flag never queues another check.
      await trx('customers').select('customer_id').where({ account_id: Number(accountId), customer_id: Number(customerId) }).forNoKeyUpdate().first();
      if (version != null) {
         const now = await ledgerVersion(trx, accountId);
         if (now != null && now !== String(version)) { stale = true; return; }
      }
      const open = await trx(TABLE).where({ account_id: accountId, billing_entity_id: entityId, customer_id: customerId }).whereNull('resolved_at');
      const openCodes = new Set(open.map(f => f.code));
      for (const f of failures) {
         if (openCodes.has(f.code)) continue;
         try {
            const [row] = await trx.transaction(sp => sp(TABLE).insert({ account_id: accountId, billing_entity_id: entityId,
               customer_id: customerId, code: f.code, detail: JSON.stringify(f.detail || {}) }).returning('*'));
            created.push(row);
         } catch (err) {
            if (err.code !== '23505') throw err; // another check opened it first
         }
      }
      const failed = new Set(failures.map(f => f.code));
      for (const flag of open) {
         if (!checked.includes(flag.code) || failed.has(flag.code)) continue;
         await trx(TABLE).where({ flag_id: flag.flag_id, account_id: accountId }).whereNull('resolved_at')
            .update({ resolved_at: trx.raw('clock_timestamp()'), resolution_reason: 'Cleared automatically: the check passed on re-run' });
         cleared.push(flag.flag_id);
      }
   });
   return { created, cleared, stale };
}

/** POST /flags/:flagId/acknowledge (Admin): resolve with a typed reason, 3-500 characters. */
async function acknowledge(db, { accountId, flagId, userId, reason }) {
   const why = text(reason, 'Reason', 500);
   if (why.length < 3) throw ruleError('Reason must be at least three characters.', 400);
   const fid = id(flagId);
   return write(db, accountId, `Acknowledge integrity flag: ${why}`.slice(0, 500), async trx => {
      const flag = await trx(TABLE).where({ account_id: Number(accountId), flag_id: fid }).first();
      if (!flag) throw ruleError('Integrity flag not found.', 404);
      if (flag.resolved_at) throw ruleError('This flag is already resolved.', 409);
      const [saved] = await trx(TABLE).where({ account_id: Number(accountId), flag_id: fid }).whereNull('resolved_at')
         .update({ resolved_at: trx.raw('clock_timestamp()'), resolved_by_user_id: Number(userId), resolution_reason: why }).returning('*');
      if (!saved) throw ruleError('This flag is already resolved.', 409);
      return saved;
   });
}

module.exports = { MESSAGE, ledgerVersion, listOpen, openCustomers, openScopes, assertNoOpenFlags, applyResults, acknowledge };
