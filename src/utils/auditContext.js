'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const { randomUUID } = require('crypto');
const { currentSignal, checkCancelled, queryRead, pendingRead } = require('./readCancellation');
const readTimeout = '60s';
const storage = new AsyncLocalStorage();

// Knex creates transaction clients from the dialect prototype, not the pool
// instance. Install at that one execution boundary so standalone legacy writes,
// explicit transactions, cascades and async ingestion use the same context.
const PgClient = require('knex/lib/dialects/postgres');
const originalQuery = PgClient.prototype.query;
const control = /^\s*(?:begin|commit|rollback|savepoint|release|set)\b/i;
const writes = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:insert|update|delete|with)\b/i;
const rowLock = /\bfor\s+(?:(?:no\s+)?key\s+)?(?:update|share)\b/i;
const auditSettings = "set_config('app.actor_user_id', ?, true), set_config('app.actor_name', ?, true), set_config('app.audit_source', ?, true), set_config('app.correlation_id', ?, true), set_config('app.audit_reason', ?, true)";
const entitySettings = "set_config('app.billing_entity_id', ?, true), set_config('search_path', ?, true)";
async function setContext(client, connection, ctx, sql = '', standaloneRead = false) {
   const user = ctx.request?.user || ctx.user;
   const req = ctx.request;
   const source = req ? `${req.method} ${req.baseUrl || ''}${req.route?.path || req.path}` : ctx.source;
   // Entity read views expose explicit legacy attribution. Search path and selection
   // are transaction-local, reset before EVERY query, and never used for writes.
   const read = /^\s*(select|with)\b/i.test(sql) && !/\b(insert into|delete from|update [\w."]+ set)\b/i.test(sql);
   // Locking reads need the original single-table scoped views.
   const searchPath = ctx.billingScope && read ? (rowLock.test(sql) ? 'billing_scope, public' : 'billing_reads, billing_scope, public') : 'public';
   const actor = [user?.user_id ? String(user.user_id) : '', user?.display_name || '', source || 'system/application', ctx.correlationId, ctx.reason || ''];
   const entity = [ctx.billingEntityId == null ? '' : String(ctx.billingEntityId), searchPath];
   if (standaloneRead) {
      // BEGIN READ ONLY has succeeded. All settings apply to the following
      // business query on this connection and expire on commit or rollback.
      await originalQuery.call(client, connection, {
         sql: `SELECT ${auditSettings}, ${entitySettings}, set_config('statement_timeout', ?, true)`,
         bindings: [...actor, ...entity, readTimeout]
      });
      return;
   }
   await originalQuery.call(client, connection, { sql: `SELECT ${auditSettings}`, bindings: actor });
   await originalQuery.call(client, connection, { sql: `SELECT ${entitySettings}`, bindings: entity });
   // Acquire the chain lock BEFORE customer/user/job locks. Acquiring it only
   // in an AFTER trigger could deadlock an employee deletion against a work
   // insert that already held the chain lock and waited for that employee FK.
   // Explicit read-only snapshots must stay nonblocking (and may be concurrent
   // with the writer used to validate their repeatable-read behavior).
   const accountId=user?.account_id || ctx.accountId;
   if(accountId && !connection.__ds2AuditReadOnly && connection.__ds2AuditAccountLocked!==Number(accountId)) {
      await originalQuery.call(client,connection,{sql:'SELECT pg_advisory_xact_lock(260026, ?::integer)',bindings:[Number(accountId)]});
      connection.__ds2AuditAccountLocked=Number(accountId);
   }
}
const auditQuery = async function auditQuery(connection, query) {
   const ctx = storage.getStore();
   const sql = typeof query === 'string' ? query : query.sql;
   if (!ctx) return originalQuery.call(this, connection, query);
   // SET TRANSACTION must precede the first query, including set_config.
   // Refresh context on transaction queries, after those control statements.
   if (control.test(sql)) {
      const pending = pendingRead(connection);
      if (pending) {
         // Knex can give up waiting for ROLLBACK after 5s. If a sibling
         // failed early, this backend must never be lent to another request
         // while either its read or its cancellation is still outstanding.
         if (/^\s*rollback\b/i.test(sql)) connection.__knex__disposed = 'Rollback overlapping a pending read';
         await pending;
      }
      if(/^\s*begin\b/i.test(sql)){connection.__ds2AuditAccountLocked=null;connection.__ds2AuditReadOnly=/read\s+only/i.test(sql);}
      if(/^\s*set\s+transaction\b/i.test(sql) && /read\s+(only|write)/i.test(sql))connection.__ds2AuditReadOnly=/read\s+only/i.test(sql);
      const result=await originalQuery.call(this, connection, query);
      if (connection.__ds2AuditReadOnly && currentSignal() && /^\s*(begin|set\s+transaction)\b/i.test(sql)) {
         try {
            await originalQuery.call(this, connection, `SET LOCAL statement_timeout = '${readTimeout}'`);
         } catch (error) {
            // Knex treats a failed BEGIN as "no transaction" and releases the connection
            // without ROLLBACK, so the open transaction would leak into the pool.
            // A failed SET TRANSACTION is a failure inside a transaction Knex rolls back itself.
            if (/^\s*begin\b/i.test(sql)) {
               try {
                  await originalQuery.call(this, connection, 'ROLLBACK');
               } catch {
                  connection.__knex__disposed = 'Rollback failed after read-only setup failure';
               }
               connection.__ds2AuditAccountLocked = null;
               connection.__ds2AuditReadOnly = false;
            }
            throw error;
         }
      }
      // PostgreSQL releases locks obtained inside a rolled-back savepoint.
      // Reacquire before the next business query even when the outer request
      // transaction continues; any earlier surviving lock is simply reentrant.
      if(/^\s*rollback\b/i.test(sql))connection.__ds2AuditAccountLocked=null;
      if(/^\s*(commit|rollback)\b/i.test(sql) && !/\bto\b/i.test(sql)){connection.__ds2AuditAccountLocked=null;connection.__ds2AuditReadOnly=false;}
      return result;
   }
   if (this.transacting) {
      // Remembered for the domino guard: the connection this context's transaction is using.
      ctx.integrityConnection = connection;
      const signal = currentSignal();
      if (signal && connection.__ds2AuditReadOnly) {
         return queryRead(this, connection, signal, async () => {
            await setContext(this, connection, ctx, sql);
            checkCancelled(signal);
            return originalQuery.call(this, connection, query);
         });
      }
      await setContext(this, connection, ctx, sql);
      return originalQuery.call(this, connection, query);
   }
   // Only explicitly opted-in standalone reads (including report CTEs) can
   // take this path. PostgreSQL enforces READ ONLY for the full statement.
   const signal = currentSignal();
   const standaloneRead = signal && /^\s*(select|with)\b/i.test(sql) && !rowLock.test(sql);
   if (standaloneRead) checkCancelled(signal);
   if (!standaloneRead && !writes.test(sql) && !ctx.billingScope) return originalQuery.call(this, connection, query);
   // Legacy one-statement writes also get atomic context and trigger capture.
   const readOnly = standaloneRead || (!writes.test(sql) && !rowLock.test(sql));
   connection.__ds2AuditAccountLocked=null;connection.__ds2AuditReadOnly=readOnly;
   await originalQuery.call(this, connection, readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
   try {
      const execute = async () => {
         await setContext(this, connection, ctx, sql, standaloneRead);
         if (standaloneRead) checkCancelled(signal);
         return originalQuery.call(this, connection, query);
      };
      const result = standaloneRead ? await queryRead(this, connection, signal, execute) : await execute();
      await originalQuery.call(this, connection, 'COMMIT');
      return result;
   } catch (error) {
      // A failed rollback must not hide the original error or let the connection be reused.
      try {
         await originalQuery.call(this, connection, 'ROLLBACK');
      } catch {
         connection.__knex__disposed = 'Rollback failed after standalone statement failure';
      }
      throw error;
   } finally {
      connection.__ds2AuditAccountLocked=null;connection.__ds2AuditReadOnly=false;
   }
};
// Domino guard: report each SUCCESSFUL transaction control statement (BEGIN, SAVEPOINT, RELEASE,
// ROLLBACK TO, COMMIT, ROLLBACK) to the per-connection tracker, so a check is queued once, after the
// OUTER commit only, and never for work a rollback or a rolled-back savepoint discarded.
const integrityTracker = require('./integrityTracker');
PgClient.prototype.query = async function trackedQuery(connection, query) {
   const control = integrityTracker.classify(typeof query === 'string' ? query : query && query.sql);
   const result = await auditQuery.call(this, connection, query);
   if (control) integrityTracker.observe(connection, control);
   return result;
};
function middleware(req, res, next) {
   const correlationId = randomUUID();
   res.setHeader('X-Correlation-ID', correlationId);
   storage.run({ request: req, correlationId }, next);
}
// `options.accountId` names the account for a system job that has no request (the nightly integrity
// check): setContext then takes the account audit lock first, the same order every financial writer uses.
function asSystem(source, fn, options = {}) {
   const parent=storage.getStore();
   return storage.run({ billingScope:parent?.billingScope, billingEntityId:parent?.billingEntityId, source, accountId:options.accountId || parent?.request?.user?.account_id || parent?.accountId, correlationId: parent?.correlationId || randomUUID() }, fn);
}
// ds2_capture_audit prefers ds2.reason over app.audit_reason. Restore both when
// a single save joins a larger transaction that may continue writing other rows.
async function isolate(trx, fn) {
   const parent = storage.getStore();
   const ctx = { ...parent, correlationId: parent?.correlationId || randomUUID(), previousReasons: null };
   return storage.run(ctx, async () => {
      const result = await fn();
      if (ctx.previousReasons) {
         const { app_reason, ledger_reason } = ctx.previousReasons;
         ctx.reason = parent?.reason;
         await trx.raw("SELECT set_config('app.audit_reason', ?, true), set_config('ds2.reason', ?, true)",
            [app_reason || '', ledger_reason || '']);
      }
      return result;
   });
}

async function setReason(trx, reason) {
   const ctx = storage.getStore();
   if (ctx) {
      const prior = await trx.raw("SELECT current_setting('app.audit_reason', true) AS app_reason, current_setting('ds2.reason', true) AS ledger_reason");
      ctx.previousReasons = prior.rows?.[0];
      ctx.reason = reason;
   }
   await trx.raw("SELECT set_config('app.audit_reason', ?, true), set_config('ds2.reason', ?, true)", [reason, reason]);
}

module.exports = { middleware, asSystem, storage, isolate, setReason };
