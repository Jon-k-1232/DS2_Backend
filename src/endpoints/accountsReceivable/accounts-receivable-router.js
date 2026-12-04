const { finish, runBatches, mapRows } = require('../../utils/cooperative');
const { readHandler } = require('../../utils/readCancellation');
const { sendDatabaseError } = require('../../serverResponses/errors');
const express = require('express');
const dayjs = require('dayjs');
const { enforceAccountId } = require('../auth/account-scope');
const accountsReceivableRouter = express.Router();
accountsReceivableRouter.param('accountID', enforceAccountId);
const accountsReceivableService = require('./accounts-receivable-service');
const { getPaginationParams, getPaginationMetadata } = require('../../utils/pagination');
// Shared with the analytics exports: RFC 4180 quoting + spreadsheet
// formula-injection guard (numbers / numeric strings are never altered).
const { csvCell, csvDate } = require('../analytics/csv-util');

const SORTABLE_AR_COLUMNS = [
   'business_name',
   'customer_name',
   'display_name',
   'bucket_0_30',
   'bucket_31_60',
   'bucket_61_90',
   'bucket_over_90','bucket_unknown','statement_credit','unapplied_credit','billing_entity_name',
   'total_outstanding',
   'last_payment_date',
   'has_work_since_last_payment',
   'oldest_days',
   'statement_date',
   'oldest_open_charge_date',
   'is_customer_active'
];
const AGE_FILTERS = ['30', '60', '90', 'over_90','unknown'];

const parseSort = req => {
   const sort = SORTABLE_AR_COLUMNS.includes(req.query.sort) ? req.query.sort : null;
   const direction = String(req.query.direction || '').toLowerCase() === 'asc' ? 'asc' : 'desc';
   return { sort, direction };
};
const parseFilter = req => (AGE_FILTERS.includes(req.query.filter) ? req.query.filter : null);

const fmtCurrencyForCsv = v => (v == null ? '' : Number(v).toFixed(2));

// Every bucket uses each remaining obligation's original date, at both cutoffs.
const EXPORT_COLUMNS = [
   { header: 'Billing Business', get:r=>r.billing_entity_name || '' },
   { header: 'Customer ID', get: r => r.customer_id },
   { header: 'Business Name', get: r => r.business_name || '' },
   { header: 'Customer Name', get: r => r.customer_name || '' },
   { header: 'Display Name', get: r => r.display_name || '' },
   { header: '0-30 Days', get: r => fmtCurrencyForCsv(r.bucket_0_30) },
   { header: '31-60 Days', get: r => fmtCurrencyForCsv(r.bucket_31_60) },
   { header: '61-90 Days', get: r => fmtCurrencyForCsv(r.bucket_61_90) },
   { header: '>90 Days', get: r => fmtCurrencyForCsv(r.bucket_over_90) },
   { header: 'Unknown age', get:r=>fmtCurrencyForCsv(r.bucket_unknown) },
   { header: 'Issued statement credit',get:r=>fmtCurrencyForCsv(r.statement_credit) },
   { header: 'Unapplied receipt credit',get:r=>fmtCurrencyForCsv(r.unapplied_credit) },
   { header: 'As of',get:r=>r.asOf },
   { header: 'Recorded through',get:r=>r.recordedThrough },
   { header: 'Aging basis',get:r=>r.aging_basis },
   { header: 'Total Owed', get: r => fmtCurrencyForCsv(r.total_outstanding) },
   { header: 'Most Recent Invoice Date', get: r => csvDate(r.statement_date || r.most_recent_invoice_date) },
   { header: 'Days Since Oldest Obligation', get: r => (r.oldest_days == null ? '' : r.oldest_days) },
   { header: 'Last Payment Date', get: r => csvDate(r.last_payment_date) },
   { header: 'Last Payment Amount', get: r => fmtCurrencyForCsv(r.last_payment_amount) },
   { header: 'Work Since Last Payment', get: r => (r.has_work_since_last_payment ? 'Yes' : 'No') },
   { header: 'Oldest Open Charge Date', get: r => csvDate(r.oldest_open_charge_date) },
   { header: 'Days Since Oldest Open Charge', get: r => (r.oldest_open_charge_days == null ? '' : r.oldest_open_charge_days) },
   { header: 'Active Customer', get: r => (r.is_customer_active === false ? 'No' : 'Yes') }
];

function* arCsvSteps(rows) {
   const header = EXPORT_COLUMNS.map(c => csvCell(c.header)).join(',');
   const dataLines = yield* mapRows(rows, r => EXPORT_COLUMNS.map(c => csvCell(c.get(r))).join(','));
   return [header, ...dataLines].join('\n');
};

const generateArCsv = rows => finish(arCsvSteps(rows));

// GET aging snapshot — one row per customer with outstanding AR (inactive
// customers included, flagged), bucketed by statement age, plus the oldest
// open charge date for the real receivable age.
accountsReceivableRouter
   .route('/aging/:accountID/:userID')
   .get(readHandler(async (req, res) => {
      const db = req.app.get('db');
      const { accountID } = req.params;
      const { search = '' } = req.query;

      try {
         const { page, limit, offset } = getPaginationParams({
            page: req.query.page || 1,
            limit: req.query.limit || 50
         });

         const { sort, direction } = parseSort(req);
         const filter = parseFilter(req);

         const { rows, totalCount, entityTotals, asOf, recordedThrough } = await accountsReceivableService.getAging(db, accountID, {
            search: typeof search === 'string' ? search : '',
            limit,
            offset,
            sort,
            direction,
            filter,asOf:req.query.asOf,recordedThrough:req.query.recordedThrough
         });

         const pagination = getPaginationMetadata(totalCount, page, limit);

         return res.status(200).send({
            arAging: {
               customers: rows,
               entityTotals,asOf,recordedThrough,
               pagination,
               searchTerm: typeof search === 'string' ? search.trim() : ''
            },
            message: 'Successfully retrieved AR aging.',
            status: 200
         });
      } catch (error) {
         if (sendDatabaseError(error, req, res)) return;
         console.error('Error fetching AR aging:', error);
         const isPaginationError = error.message && error.message.includes('Invalid pagination');
         const statusCode = error.statusCode || (isPaginationError ? 400 : 500);
         return res.status(statusCode).send({
            message: error.message || 'An error occurred while retrieving AR aging.',
            status: statusCode
         });
      }
   }));

// CSV export — full dataset (no pagination), honors the same search filter.
accountsReceivableRouter
   .route('/aging/:accountID/:userID/export')
   .get(readHandler(async (req, res) => {
      const db = req.app.get('db');
      const { accountID } = req.params;
      const { search = '' } = req.query;

      try {
         const { sort, direction } = parseSort(req);
         const filter = parseFilter(req);

         // High limit instead of unbounded: protects the server if the customer
         // list ever balloons.  10k rows is well above realistic AR size.
         const { rows } = await accountsReceivableService.getAging(db, accountID, {
            search: typeof search === 'string' ? search : '',
            limit: 10000,
            offset: 0,
            sort,
            direction,
            filter,asOf:req.query.asOf,recordedThrough:req.query.recordedThrough
         });

         const csv = await runBatches(arCsvSteps(rows));
         const fileName = `accounts_receivable_${dayjs().format('YYYYMMDD_HHmmss')}.csv`;

         res.setHeader('Content-Type', 'text/csv');
         res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
         return res.status(200).send(csv);
      } catch (error) {
         if (sendDatabaseError(error, req, res)) return;
         console.error('Error exporting AR aging:', error);
         return res.status(error.statusCode || 500).send({
            message: error.message || 'An error occurred while exporting AR aging.',
            status: error.statusCode || 500
         });
      }
   }));

module.exports = accountsReceivableRouter;
// Exposed for unit tests of the CSV export.
module.exports.generateArCsv = generateArCsv;
