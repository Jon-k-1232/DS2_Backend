'use strict';
const { parseOptions, targetTransaction, runCli } = require('./admin-cli');
const recheck = require('../../src/endpoints/billingRules/recheck');
const audit = require('../../src/utils/auditContext');
const { lockCustomerLedger } = require('../../src/endpoints/payments/ledger-helpers');
const transactions = require('../../src/endpoints/transactions/sharedTransactionFunctions');

const source = 'script/mark-business-work-nonbillable';

async function selectedLines(db, accountId, entity, transactionId) {
   const trackerReason = `Tracker business ${entity.name}: not billable there`;
   const rows = await recheck.candidates(db, accountId, null, transactionId, { includeEffectiveEntity: true });
   return rows.filter(row => row.effectiveEntityId === entity.billing_entity_id || row.reasons.includes(trackerReason))
      .map(recheck.present);
}

async function run(db, options) {
   const { accountId, actorId, reason, apply } = options;
   const { entityId, planned } = await targetTransaction(db, options, source, false, async (trx, entity) => ({
      entityId: entity.billing_entity_id, planned: await selectedLines(trx, accountId, entity)
   }));
   const lines = [];
   for (const row of planned) {
      const line = { transaction_id: row.transactionId, customer_id: row.customerId,
         amount: row.amount, status: row.wrongBusiness ? 'wrongBusiness' : 'planned' };
      if (apply && !row.wrongBusiness) {
         try {
            const result = await targetTransaction(db, options, source, true, (trx, entity) => audit.isolate(trx, async () => {
               await lockCustomerLedger(trx, accountId, row.customerId);
               if (entity.billing_entity_id !== entityId) return { status: 'changed' };
               const [current] = await selectedLines(trx, accountId, entity, row.transactionId);
               if (!current || current.customerId !== row.customerId) return { status: 'changed' };
               if (current.wrongBusiness) return { status: 'wrongBusiness' };
               await audit.setReason(trx, reason);
               await transactions.updateTransactionCore(trx, { accountId, actorId, markNotBillable: true,
                  transaction: { transactionID: current.transactionId, customerID: current.customerId } });
               return { status: 'applied', applied_amount: current.amount };
            }));
            Object.assign(line, result);
         } catch (err) {
            line.status = 'error';
            line.message = err.statusCode >= 400 && err.statusCode < 500 ? err.message : 'Could not update this line.';
         }
      }
      lines.push(line);
   }
   const counts = { found: lines.length, applied: 0, skipped: 0, errors: 0 };
   const clients = new Map();
   let totalCents = 0;
   let appliedCents = 0;
   for (const line of lines) {
      const cents = Math.round(line.amount * 100);
      const client = clients.get(line.customer_id) || { customer_id: line.customer_id, found: 0, applied: 0, skipped: 0,
         totalCents: 0, appliedCents: 0 };
      client.found++;
      client.totalCents += cents;
      totalCents += cents;
      if (line.status === 'applied') {
         counts.applied++;
         client.applied++;
         const written = Math.round(line.applied_amount * 100);
         client.appliedCents += written;
         appliedCents += written;
      } else if (line.status !== 'planned') {
         counts.skipped++;
         client.skipped++;
         if (line.status === 'error') counts.errors++;
      }
      clients.set(line.customer_id, client);
   }
   return { account_id: accountId, billing_entity_id: entityId, dry_run: !apply, counts,
      total_amount: totalCents / 100, applied_amount: appliedCents / 100,
      per_client: Array.from(clients.values(), ({ totalCents, appliedCents, ...client }) =>
         ({ ...client, total_amount: totalCents / 100, applied_amount: appliedCents / 100 })), lines };
}

if (require.main === module) runCli(parseOptions, run).catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { parseOptions, selectedLines, run };
