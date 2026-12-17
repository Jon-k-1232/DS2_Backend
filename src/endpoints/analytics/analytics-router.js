const { readHandler, checkCancelled, CancelledError } = require('../../utils/readCancellation');
const { sendDatabaseError } = require('../../serverResponses/errors');
const express = require('express');
const { id } = require('../../utils/ledgerAction');
const { getPaginationParams, getPaginationMetadata } = require('../../utils/pagination');
const { cents, today } = require('../payments/receipt-values');
const { ruleError } = require('../payments/ledger-helpers');
const dayjs = require('dayjs');
const { enforceAccountId } = require('../auth/account-scope');
const analyticsRouter = express.Router();
analyticsRouter.param('accountID', enforceAccountId);
const analyticsService = require('./analytics-service');
const accountsReceivableService = require('../accountsReceivable/accounts-receivable-service');
const archiver = require('archiver');
// Every CSV cell goes through csvCell (quoting + formula-injection guard that
// leaves numbers / numeric strings alone); date-only cells through csvDate.
const { csvDate, csvRow } = require('./csv-util');
const reporting = require('./reporting-model');
const { performanceCsv, performancePdf } = require('./reporting-export');
const reportOptions = req => ({ ...req.query, excludeIds: parseExclude(req) });

// Customer ids to exclude from analytics, from the ?exclude=1,2,3 query param.
const parseExclude = req =>
   String(req.query.exclude || '')
      .split(',')
      .filter(Boolean)
      .map(Number)
      .filter(n => Number.isInteger(n) && n > 0);

const sendCsv = (res, fileName, lines) => {
   res.setHeader('Content-Type', 'text/csv');
   res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
   return res.status(200).send(lines.join('\n'));
};

const buildClientRatesCsvLines = (clients, years) => {
   const header = [
      'Customer',
      ...years.flatMap(y => [`${y} Cohort Hours`, `${y} Net Issued`, `${y} Cohort Rate`, `${y} Agreed`, `${y} Margin`, `${y} Work Entered`, `${y} Cost Basis`, `${y} Unknown Cost Rows`]),
      'Last Full-Year Rate',
      'YoY %',
      'Suggested Rate'
   ];
   const lines = [csvRow(header)];
   clients.forEach(c => {
      const cells = [c.display_name];
      years.forEach(y => {
         const row = c.years[y];
         cells.push(
            row ? row.hours : '',
            row ? row.total_billed : '',
            row && row.effective_rate != null ? row.effective_rate : '',
            row && row.agreed_rate != null ? row.agreed_rate : '',
            row && row.margin != null ? row.margin : '',
            row?.work_entered_value ?? '', row?.cost_status ?? '', row?.unknown_cost_count ?? ''
         );
      });
      cells.push(c.last_full_year_rate ?? '', c.yoy_pct ?? '', c.suggested_rate ?? '');
      lines.push(csvRow(cells));
   });
   return lines;
};

// Measure columns shared by every effort section: [header, response field].
const EFFORT_COLUMNS = [
   ['Hours', 'hours'],
   ['Billable Hours', 'billable_hours'],
   ['Non-Billable Hours', 'nonbillable_hours'],
   ['Unposted Hours', 'unposted_hours'],
   ['Share of Total Hours %', 'share_of_hours_pct'],
   ['Labor Cost', 'labor_cost'],
   ['Known Labor Cost', 'known_labor_cost'],
   ['Cost Basis', 'cost_status'],
   ['Estimated Cost Rows', 'estimated_cost_count'],
   ['Estimated Labor Amount', 'estimated_labor_cost'],
   ['Unknown Cost Rows', 'unknown_cost_count'],
   ['Standard Value With Unknown Cost', 'unknown_cost_standard_value'],
   ['Standard Work Value', 'standard_work_value'],
   ['Entries', 'entries']
];

const buildEffortCsvLines = effort => {
   const lines = [];
   // identity: [header, response field] pairs naming the row, before the measures.
   const section = (title, identity, rows) => {
      const columns = [...identity, ...EFFORT_COLUMNS];
      lines.push('', csvRow([title]), csvRow(columns.map(([header]) => header)));
      rows.forEach(r => lines.push(csvRow(columns.map(([, field]) => r[field]))));
   };
   const workType = [['Work Type', 'work_type']];
   const client = [['Customer ID', 'customer_id'], ['Customer', 'customer']];
   section('Effort Summary (all tracked time)', [], [effort.summary]);
   section('Effort by Work Type', workType, effort.byWorkType);
   section('Effort by Staff', [['Staff ID', 'user_id'], ['Staff', 'staff'], ['Active Staff', 'is_active']], effort.byStaff);
   section('Effort by Client', client, effort.byClient);
   section('Effort by Month', [['Year', 'year'], ['Month', 'month']], effort.byMonth);
   section('Top Clients by Hours', client, effort.topClientsByHours);
   section('Top Work Types by Cost', workType, effort.topWorkTypesByCost);
   lines.push('');
   Object.entries(effort.definitions).forEach(entry => lines.push(csvRow(entry)));
   return lines;
};

const buildTimeAllocationCsvLines = data => {
   const lines = [];
   lines.push(csvRow([`Time Allocation ${data.year}`]));
   lines.push('');
   lines.push('Summary');
   lines.push(csvRow(['Total Hours', 'Billable Hours', 'Non-Billable Hours', 'Billable %', 'Net Issued Amount', 'Work Entered Value', 'Held Tracker Hours']));
   lines.push(csvRow([data.summary.total_hours, data.summary.billable_hours, data.summary.nonbillable_hours, data.summary.billable_pct ?? '', data.summary.billed_amount, data.summary.work_entered_value, data.summary.held_hours]));
   lines.push('');
   lines.push('By Work Description');
   lines.push(csvRow(['Work Description', 'Hours', 'Billable Hours', 'Non-Billable Hours', 'Net Issued Amount', 'Entries']));
   data.byWorkDescription.forEach(r => lines.push(csvRow([r.work_description, r.hours, r.billable_hours, r.nonbillable_hours, r.billed_amount, r.entries])));
   lines.push('');
   lines.push(csvRow(['By Customer (top 20 by hours)']));
   lines.push(csvRow(['Customer ID', 'Customer', 'Hours', 'Net Issued Amount']));
   data.byCustomer.forEach(r => lines.push(csvRow([r.customer_id, r.customer, r.hours, r.billed_amount])));
   lines.push('');
   lines.push('By Month');
   lines.push(csvRow(['Month', 'Billable Hours', 'Non-Billable Hours', 'Net Issued Amount']));
   data.monthly.forEach(r => lines.push(csvRow([r.month, r.billable_hours, r.nonbillable_hours, r.billed_amount])));
   lines.push('');
   lines.push(csvRow(['Raw Tracker By Category (includes held/unprocessed entries)']));
   lines.push(csvRow(['Category', 'Hours', 'Entries']));
   data.trackerByCategory.forEach(r => lines.push(csvRow([r.category, r.hours, r.entries])));
   lines.push(...buildEffortCsvLines(data.effort));
   return lines;
};

const buildWipCsvLines = rows => {
   const lines = [
      csvRow(['Customer', 'Unbilled Amount', 'Unbilled Hours', 'Entries', 'Oldest Date', 'Days Old', '0-30', '31-60', '61-90', '>90', 'Future-Dated Entries', 'Future-Dated Amount'])
   ];
   rows.forEach(r =>
      lines.push(
         csvRow([
            r.display_name,
            r.unbilled_amount,
            r.unbilled_hours,
            r.entries,
            csvDate(r.oldest_date),
            r.days_old ?? '',
            r.bucket_0_30,
            r.bucket_31_60,
            r.bucket_61_90,
            r.bucket_over_90,
            r.future_dated_count ?? 0,
            r.future_dated_amount ?? 0
         ])
      )
   );
   return lines;
};

// AR uses original debt dates. Balance forward is never new revenue.
const buildArAgingCsvLines = rows => {
   const lines = [
      csvRow([
         'Customer',
         '0-30',
         '31-60',
         '61-90',
         '>90',
         'Total Owed',
         'Most Recent Invoice',
         'Last Payment',
         'Oldest Open Charge',
         'Days Since Oldest Open Charge',
         'Active Customer',
         // Appended last so every existing column keeps its position. A balance of unknown age is dated in no other bucket.
         'Unknown age'
      ])
   ];
   rows.forEach(r =>
      lines.push(
         csvRow([
            r.display_name,
            r.bucket_0_30,
            r.bucket_31_60,
            r.bucket_61_90,
            r.bucket_over_90,
            r.total_outstanding,
            csvDate(r.statement_date || r.most_recent_invoice_date),
            csvDate(r.last_payment_date),
            csvDate(r.oldest_open_charge_date),
            r.oldest_open_charge_days ?? '',
            r.is_customer_active === false ? 'No' : 'Yes',
            r.bucket_unknown ?? 0
         ])
      )
   );
   return lines;
};

// Whole-period totals stay visible on every page. The four grids have
// independent row counts and share the requested page and limit.
function pageBillingDetails(data, { page, limit, offset }) {
   const order = {
      cohorts: (a, b) => b.invoice_id - a.invoice_id,
      attribution: (a, b) => b.invoice_id - a.invoice_id || b.work_id - a.work_id,
      work: (a, b) => b.work_id - a.work_id,
      events: (a, b) => b.date.localeCompare(a.date) || (b.invoice_id ?? 0) - (a.invoice_id ?? 0)
         || a.kind.localeCompare(b.kind) || (a.billing_entity_id ?? 0) - (b.billing_entity_id ?? 0) || a.amount - b.amount
   };
   const result = { ...data, pagination: {} };
   for (const [section, compare] of Object.entries(order)) {
      const rows = data[section];
      result.pagination[section] = getPaginationMetadata(rows.length, page, limit);
      result[section] = rows.sort(compare).slice(offset, offset + limit);
   }
   return result;
}

for (const suffix of ['', '/export']) {
   analyticsRouter.get(`/billingPerformance/:accountID/:userID${suffix}`, readHandler(async (req, res) => {
      try {
         if (suffix && req.query.format && !['csv','pdf'].includes(req.query.format)) throw Object.assign(new Error('Export format must be csv or pdf.'), { statusCode:400 });
         let pagination;
         if (!suffix) {
            try {
               pagination = getPaginationParams({ limit: 50, ...req.query });
            } catch (error) {
               throw ruleError(error.message, 400);
            }
         }
         const data = await analyticsService.getBillingPerformance(req.app.get('db'), Number(req.params.accountID), reportOptions(req));
         if (!suffix) return res.send({ status:200, billingPerformance:pageBillingDetails(data, pagination) });
         if (req.query.format === 'pdf') {
            const bytes = await performancePdf(data);
            checkCancelled();
            return res.type('application/pdf').set('Content-Disposition','attachment; filename="billing_performance.pdf"').send(bytes);
         }
         return sendCsv(res, 'billing_performance.csv', performanceCsv(data));
      } catch (error) {
         if (sendDatabaseError(error, req, res)) return;
         const status=error.statusCode || 500;
         return res.status(status).send({status,message:status===500?'Unable to build billing performance. Please retry.':error.message});
      }
   }));
}

// Per-client billing history: hours, billed, effective hourly rate per year,
// firm percentile, and a suggested current-year rate.
analyticsRouter.route('/clientRates/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const yearsBack = req.query.yearsBack ?? 6;
      const clientRates = await analyticsService.getClientRates(db, accountID, { ...reportOptions(req), yearsBack });
      res.send({ clientRates, message: 'Successfully retrieved client rates.', status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while retrieving client rates.', status: err.statusCode || 500 });
   }
}));

analyticsRouter.route('/clientRates/:accountID/:userID/export').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const yearsBack = req.query.yearsBack ?? 6;
      const { clients, years } = await analyticsService.getClientRates(db, accountID, { ...reportOptions(req), yearsBack });
      return sendCsv(res, `client_rates_${dayjs().format('YYYYMMDD_HHmmss')}.csv`, buildClientRatesCsvLines(clients, years));
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while exporting client rates.', status: err.statusCode || 500 });
   }
}));

// Year time allocation: billable vs administrative and everything else,
// by work description / employee / customer / month, plus the raw tracker view.
analyticsRouter.route('/timeAllocation/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const timeAllocation = await analyticsService.getTimeAllocation(db, accountID, reportOptions(req));
      res.send({ timeAllocation, message: 'Successfully retrieved time allocation.', status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while retrieving time allocation.', status: err.statusCode || 500 });
   }
}));

analyticsRouter.route('/timeAllocation/:accountID/:userID/export').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const data = await analyticsService.getTimeAllocation(db, accountID, reportOptions(req));
      return sendCsv(res, `time_allocation_${data.year}_${dayjs().format('YYYYMMDD_HHmmss')}.csv`, buildTimeAllocationCsvLines(data));
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while exporting time allocation.', status: err.statusCode || 500 });
   }
}));

// Record/update the agreed rate for a client-year (rate card).
analyticsRouter.route('/rateAgreement/:accountID/:userID').post(express.json(), async (req, res, next) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const { customerId, year, agreedRate, notes } = req.body || {};
      const numericCustomer = id(customerId);
      const numericYear = typeof year === 'string' ? Number(year) : year;
      if (!Number.isInteger(numericYear) || numericYear < 2000 || numericYear > 2100) {
         throw ruleError('Enter an agreement year from 2000 to 2100.', 400);
      }
      const numericRate = cents(agreedRate) / 100;
      const agreement = await analyticsService.upsertRateAgreement(db, accountID, {
         customerId: numericCustomer,
         year: numericYear,
         agreedRate: numericRate,
         notes,
         userId: Number(req.user.user_id)
      });
      res.send({ agreement, message: 'Successfully saved rate agreement.', status: 200 });
   } catch (err) {
      next(err);
   }
});

// Unbilled work aged from transaction date.
analyticsRouter.route('/wipAging/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const wipAging = await analyticsService.getWipAging(db, accountID, reportOptions(req));
      res.send({ wipAging, message: 'Successfully retrieved WIP aging.', status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while retrieving WIP aging.', status: err.statusCode || 500 });
   }
}));

// Budget vs actual for parent jobs with an agreed amount.
analyticsRouter.route('/jobBudgets/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const jobBudgets = await analyticsService.getJobBudgets(db, accountID, reportOptions(req));
      res.send({ jobBudgets, message: 'Successfully retrieved job budgets.', status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while retrieving job budgets.', status: err.statusCode || 500 });
   }
}));

// Year-end packet: one zip with the four review reports for the year —
// client rates, time allocation, WIP aging, and AR aging.
analyticsRouter.route('/yearEndPacket/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   let archive;
   const disconnected = Promise.withResolvers();
   const abortArchive = () => {
      archive.unpipe(res);
      archive.abort();
      disconnected.resolve();
   };
   const failExport = err => {
      if (archive) {
         archive.unpipe(res);
         archive.abort();
      }
      if (res.destroyed || res.writableEnded) return;
      // Once ZIP bytes are sent, a JSON error would corrupt the file and a
      // normal end would falsely advertise a completed download.
      if (res.headersSent) return res.destroy(err);
      res.removeHeader('Content-Disposition');
      if (sendDatabaseError(err, req, res)) return;
      res.status(err.statusCode || 500).type('application/json').send({ message: err.message || 'An error occurred while building the year-end packet.', status: err.statusCode || 500 });
   };
   try {
      const billingDay = today();
      const year = req.query.year == null ? Number(billingDay.slice(0, 4)) - 1 : Number(req.query.year);
      const yearEnd = `${year}-12-31`;
      const asOf = req.query.asOf || (yearEnd < billingDay ? yearEnd : billingDay);
      const {clientRates, timeAllocation, wipRows, performance, opts} = await db.transaction(async trx => {
         await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         // All worksheets use the requested year/end cutoff and one knowledge boundary.
         const prepared = await reporting.load(trx, accountID, { ...reportOptions(req), year, asOf });
         const opts = prepared.options;
         const clientRates = await analyticsService.getClientRates(trx, accountID, { ...opts, yearsBack: 6 }, prepared);
         const timeAllocation = await analyticsService.getTimeAllocation(trx, accountID, opts, prepared);
         const wipRows = await analyticsService.getWipAging(trx, accountID, opts, prepared);
         const performance = await analyticsService.getBillingPerformance(trx, accountID, opts, prepared);
         // AR owns its independent reconciliation snapshot at the same cutoffs.
         return {clientRates, timeAllocation, wipRows, performance, opts};
      });
      const aging = await accountsReceivableService.getAging(db, accountID, { ...opts, limit: 10000, offset: 0 });
      const performancePdfBytes = await performancePdf(performance);

      checkCancelled();
      const arLines = buildArAgingCsvLines(aging.rows);

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="year_end_packet_${year}.zip"`);

      archive = archiver('zip', { zlib: { level: 9 } });
      archive.on('error', err => {
         console.log(err);
         failExport(err);
      });
      req.signal?.addEventListener('abort', abortArchive, { once: true });
      archive.pipe(res);
      archive.append(buildClientRatesCsvLines(clientRates.clients, clientRates.years).join('\n'), { name: `client_rates_${year}.csv` });
      archive.append(buildTimeAllocationCsvLines(timeAllocation).join('\n'), { name: `time_allocation_${year}.csv` });
      archive.append(buildWipCsvLines(wipRows).join('\n'), { name: 'wip_unbilled_aging.csv' });
      archive.append(arLines.join('\n'), { name: 'accounts_receivable_aging.csv' });
      archive.append(performanceCsv(performance).join('\n'), { name: `billing_performance_${year}.csv` });
      archive.append(performancePdfBytes, { name: `billing_performance_${year}.pdf` });
      archive.append(JSON.stringify({ version: 2, period: performance.period, definitions: performance.definitions }, null, 2), { name: 'reporting_basis.json' });
      await Promise.race([archive.finalize(), disconnected.promise]);
      checkCancelled();
   } catch (err) {
      if (err instanceof CancelledError) throw err;
      console.log(err);
      failExport(err);
   } finally {
      req.signal?.removeEventListener('abort', abortArchive);
   }
}));

// Tax-season hours per employee per week, this year vs last.
analyticsRouter.route('/taxSeasonCapacity/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const taxSeasonCapacity = await analyticsService.getTaxSeasonCapacity(db, accountID, reportOptions(req));
      res.send({ taxSeasonCapacity, message: 'Successfully retrieved tax season capacity.', status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while retrieving tax season capacity.', status: err.statusCode || 500 });
   }
}));

// Customer list + default-excluded ids for the analytics "filter out" picker.
analyticsRouter.route('/exclusions/:accountID/:userID').get(readHandler(async (req, res) => {
   const db = req.app.get('db');
   const { accountID } = req.params;
   try {
      const exclusions = await analyticsService.getExcludableCustomers(db, accountID, { includeInactive: req.query.includeInactive === 'true' });
      res.send({ exclusions, message: 'Successfully retrieved exclusion options.', status: 200 });
   } catch (err) {
      if (sendDatabaseError(err, req, res)) return;
      console.log(err);
      res.status(err.statusCode || 500).send({ message: err.message || 'An error occurred while retrieving exclusion options.', status: err.statusCode || 500 });
   }
}));

const { clientWorkCsv, clientWorkPdf } = require('./client-work');
for (const suffix of ['', '/export']) {
   analyticsRouter.get(`/clientWork/:accountID/:userID${suffix}`, readHandler(async (req, res) => {
      try {
         const { format = 'csv' } = req.query;
         if (suffix && !['csv', 'pdf'].includes(format)) throw ruleError('Export format must be csv or pdf.', 400);
         const clientWork = await analyticsService.getClientWork(req.app.get('db'), Number(req.params.accountID), req.query);
         if (!suffix) return res.send({ status: 200, clientWork });
         const { start, end } = clientWork.period;
         const filename = `client_work_${start}_${end}.${format}`;
         if (format === 'csv') return sendCsv(res, filename, clientWorkCsv(clientWork));
         const bytes = await clientWorkPdf(clientWork);
         checkCancelled();
         return res.type('application/pdf').set('Content-Disposition', `attachment; filename="${filename}"`).send(bytes);
      } catch (error) {
         if (sendDatabaseError(error, req, res)) return;
         const status = error.statusCode || 500;
         return res.status(status).send({ status, message: status === 500 ? 'Unable to build client work report. Please retry.' : error.message });
      }
   }));
}

module.exports = analyticsRouter;
// Exposed for unit tests of the CSV builders.
module.exports.csvBuilders = { buildClientRatesCsvLines, buildTimeAllocationCsvLines, buildWipCsvLines, buildArAgingCsvLines };
