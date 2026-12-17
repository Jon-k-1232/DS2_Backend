'use strict';

const model = require('./reporting-model');
const { clientEffort } = require('./time-effort');
const { csvDate, csvRow } = require('./csv-util');
const { ruleError } = require('../payments/ledger-helpers');

const definitions = {
   entries: 'Posted Time and Charge rows by service date, through the earlier of End and As of. Work uses the worked-for business.',
   hours: 'Billable plus nonbillable posted hours. Each tracker counts once, including time posted as a flat Charge.',
   work_value: 'Standard value of all posted work, including nonbillable work. Write-offs never reduce hours or work value.',
   written_off: 'Prebill concessions plus bad-debt write-offs by write-off date and billed-by business. A write-off is positive.',
   billed: 'Net issued charges by billed-by business and statement date, including prebill concessions once and corrections on their effective dates.',
   unposted_hours: 'Tracker work suggested for this client is unconfirmed and excluded from posted hours and work value.'
};

const measures = ['entries', 'hours', 'billable_hours', 'nonbillable_hours', 'unposted_hours',
   'work_value', 'written_off', 'writeoff_prebill', 'writeoff_bad_debt', 'billed'];
const zeros = () => Object.fromEntries(measures.map(key => [key, 0]));

async function getClientWork(db, accountId, input = {}) {
   const { customers, start, end, asOf, recordedThrough, entityId = 'all' } = input;
   const parts = typeof customers === 'string' ? customers.split(',') : [];
   const ids = parts.map(Number);
   if (!ids.length || ids.length > 200 || new Set(ids).size !== ids.length ||
      parts.some((part, i) => !/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(ids[i]))) {
      throw ruleError('Select 1 to 200 distinct positive client IDs.', 400);
   }
   if (!start || !end) throw ruleError('Start and end dates are required.', 400);
   if (typeof entityId !== 'string' && typeof entityId !== 'number') throw ruleError('Select a valid business.', 400);
   // Whitelist cutoffs so exclusions and ambient business selection cannot change the client list.
   const d = await model.load(db, accountId, { start, end, asOf, recordedThrough, entityId }, { reportName: 'clientWork' });
   return buildClientWork(d, ids);
}

function buildClientWork(d, ids) {
   const { start, end, asOf, recordedThrough, entityId } = d.options;
   const entity = entityId == null ? 'All businesses' : d.entityName(entityId);
   const names = new Map(d.customers.map(c => [c.customer_id, c.display_name]));
   const rows = new Map(ids.map(customer_id => {
      if (!names.has(customer_id)) throw ruleError('Client not found.', 404);
      return [customer_id, { customer_id, customer: names.get(customer_id) || `Client ${customer_id}`, ...zeros() }];
   }));
   const selected = (r, customer, business) => rows.has(customer) && (entityId == null || business === entityId)
      && r.date >= start && r.date <= end && r.date <= asOf;
   const work = w => selected(w, w.customer_id, w.worked_for_entity_id);
   const financial = e => selected(e, e.customer_id, e.billing_entity_id);
   const posted = d.postedEffort.filter(work);
   const trackers = d.unpostedEffort.filter(t => selected(t, t.suggested_customer_id, t.worked_for_entity_id));
   const hours = new Map(posted.map(w => [w.transaction_id, w.hours]));
   const identity = (date, { customer_id, customer }) => ({ date, customer_id, customer });
   const detail = d.work.filter(work).map(w => {
      const row = rows.get(w.customer_id);
      row.entries++;
      row.work_value += w.standard;
      return { ...identity(w.date, row), staff: w.employee, work_type: w.work_description,
         kind: w.isTime ? 'Time' : 'Charge', hours: hours.get(w.transaction_id) ?? 0,
         billable: !!w.is_transaction_billable, value: w.standard / 100 };
   });
   const unposted = trackers.map(t => ({
      ...identity(t.date, rows.get(t.suggested_customer_id)), staff: t.staff,
      work_type: `Unposted tracker work: ${String(t.category || '').trim() || '(uncategorized)'}`,
      hours: t.hours, value: t.standard / 100
   }));
   // Event amounts are already signed cents. Prebill is also reflected in net issued charges.
   const writeoffs = d.writeoffEvents.filter(financial).map(e => {
      const row = rows.get(e.customer_id);
      row[e.kind === 'prebill concession' ? 'writeoff_prebill' : 'writeoff_bad_debt'] += e.amount;
      row.written_off += e.amount;
      return { ...identity(e.date, row), kind: e.kind, amount: e.amount / 100 };
   });
   const invoices = new Map(d.documents.map(doc => [doc.id, doc.number]));
   const billing = d.billingEvents.filter(financial).map(e => {
      const row = rows.get(e.customer_id);
      row.billed += e.net;
      return { ...identity(e.date, row), invoice_number: invoices.get(e.invoice_id) ?? null, kind: e.kind, amount: e.net / 100 };
   });

   // Keep money in cents and apportioned effort in hundredths until after summation.
   // Round unconfirmed time independently so it cannot shift a posted hundredth.
   const customerName = id => rows.get(id).customer;
   for (const e of clientEffort({ posted, customerName })) {
      const row = rows.get(e.customer_id);
      row.billable_hours = Math.round(e.billable_hours * 100);
      row.nonbillable_hours = Math.round(e.nonbillable_hours * 100);
      row.hours = row.billable_hours + row.nonbillable_hours;
   }
   for (const e of clientEffort({ unposted: trackers, customerName })) {
      rows.get(e.customer_id).unposted_hours = Math.round(e.unposted_hours * 100);
   }
   const clients = [...rows.values()], totals = zeros();
   for (const row of clients) for (const key of measures) totals[key] += row[key];
   for (const row of [...clients, totals]) for (const key of measures) if (key !== 'entries') row[key] /= 100;
   for (const section of [detail, writeoffs, billing, unposted]) section.sort((a, b) => a.date.localeCompare(b.date));
   return { version: 1, period: { start, end, asOf, recordedThrough, entity, entityId }, definitions,
      clients, totals, detail, writeoffs, billing, unposted };
}

const title = 'Client Work Report';
const labels = ['Entries', 'Hours', 'Billable hours', 'Nonbillable hours', 'Unposted hours',
   'Work value', 'Written off', 'Prebill', 'Bad debt', 'Billed'];

function clientWorkCsv(data) {
   const p = data.period;
   const lines = [csvRow([title]), csvRow(['Start', csvDate(p.start), 'End', csvDate(p.end)]),
      csvRow(['As of', csvDate(p.asOf), 'Recorded through', p.recordedThrough, 'Business', p.entity])];
   const section = (name, headers, rows, keys) => {
      lines.push('', csvRow([name]), csvRow(headers));
      for (const row of rows) lines.push(csvRow(keys.map(key => key === 'date' ? csvDate(row.date) : row[key])));
   };
   const client = ['Customer ID', 'Customer'];
   const dated = ['Date', ...client], keys = ['date', 'customer_id', 'customer'];
   section('Summary', [...client, ...labels], [...data.clients, { customer: 'Totals', ...data.totals }],
      ['customer_id', 'customer', ...measures]);
   section('Work entries', [...dated, 'Staff', 'Work type', 'Kind', 'Hours', 'Billable', 'Value'], data.detail,
      [...keys, 'staff', 'work_type', 'kind', 'hours', 'billable', 'value']);
   section('Write-offs', [...dated, 'Kind', 'Amount'], data.writeoffs, [...keys, 'kind', 'amount']);
   section('Billing events', [...dated, 'Invoice number', 'Kind', 'Amount'], data.billing, [...keys, 'invoice_number', 'kind', 'amount']);
   section('Unposted tracker work', [...dated, 'Staff', 'Work type', 'Hours', 'Value'], data.unposted,
      [...keys, 'staff', 'work_type', 'hours', 'value']);
   lines.push('', csvRow(['Definitions']));
   for (const entry of Object.entries(data.definitions)) lines.push(csvRow(entry));
   return lines;
}

function clientWorkPdf(data) {
   const PDFDocument = require('pdfkit');
   return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 36, bufferPages: true });
      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const p = data.period;
      const width = 720;
      const line = (text, size = 10, bold = false) => {
         doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).text(text, 36, doc.y, { width, paragraphGap: 4 });
      };
      line(title, 20, true);
      line(`${p.entity}  |  ${p.start} to ${p.end}  |  USD`, 12);
      line(`As of ${p.asOf}  |  Recorded through ${p.recordedThrough}`);
      doc.moveDown();

      const widths = [150, 40, 47, 47, 57, 49, 70, 70, 60, 60, 70];
      const header = ['Client', 'Entries', 'Hours', 'Billable', 'Nonbillable', 'Unposted', ...labels.slice(5)];
      const tableRow = (cells, bold) => {
         doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
         const options = i => ({ width: widths[i] - 4, align: i ? 'right' : 'left' });
         const height = Math.max(...cells.map((cell, i) => doc.heightOfString(cell, options(i)))) + 8;
         if (doc.y + height > 574) {
            doc.addPage();
            tableRow(header, true);
            doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
         }
         const y = doc.y;
         let x = 36;
         cells.forEach((cell, i) => {
            doc.text(cell, x, y, options(i));
            x += widths[i];
         });
         doc.y = y + height;
         doc.moveTo(36, doc.y - 4).lineTo(756, doc.y - 4).strokeColor('#bbc6cf').stroke();
      };
      tableRow(header, true);
      for (const row of [...data.clients, data.totals]) {
         const total = row === data.totals;
         let name = total ? 'Totals' : `#${row.customer_id}  ${row.customer}`;
         // Let exceptionally long names flow across pages outside the fixed columns.
         if (doc.heightOfString(name, { width: 146 }) > 460) {
            line(name);
            name = `#${row.customer_id}`;
         }
         tableRow([name, String(row.entries), ...measures.slice(1).map(key => row[key].toFixed(2))], total);
      }

      const sections = [
         ['Work entries', data.detail, r => `${r.kind}  |  ${r.hours.toFixed(2)} h  |  ${r.billable ? 'Billable' : 'Nonbillable'}  |  $${r.value.toFixed(2)}  |  ${r.staff}  |  ${r.work_type}`],
         ['Write-offs', data.writeoffs, r => `${r.kind}  |  $${r.amount.toFixed(2)}`],
         ['Billing events', data.billing, r => `Invoice ${r.invoice_number ?? 'N/A'}  |  ${r.kind}  |  $${r.amount.toFixed(2)}`]
      ].map(([heading, records, format]) => [heading, Map.groupBy(records, r => r.customer_id), format]);
      doc.addPage();
      for (const client of data.clients) {
         if (doc.y > 500) doc.addPage();
         line(`#${client.customer_id}  ${client.customer}`, 14, true);
         for (const [heading, groups, format] of sections) {
            const records = groups.get(client.customer_id);
            if (doc.y > 535) doc.addPage();
            line(records ? heading : `${heading} - None`, 11, true);
            for (const r of records || []) line(`${r.date}  |  ${format(r)}`);
         }
         doc.moveDown();
      }
      if (doc.y > 390) doc.addPage();
      line('Definitions', 14, true);
      for (const definition of Object.values(data.definitions)) line(definition);
      const { count } = doc.bufferedPageRange();
      for (let i = 0; i < count; i++) {
         doc.switchToPage(i);
         doc.fontSize(8).text(`${title}   |   ${i + 1} / ${count}`, 36, 586, { lineBreak: false });
      }
      doc.end();
   });
}

module.exports = { getClientWork, clientWorkCsv, clientWorkPdf };
