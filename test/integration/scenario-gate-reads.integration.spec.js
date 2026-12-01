'use strict';
const { Scenario, ok, expect, today, ago } = require('./_scenario');
const dayjs = require('dayjs');
const invoiceService = require('../../src/endpoints/invoice/invoice-service');
const scope = require('../../src/endpoints/billingEntities/entity-context');
const reference = require('../endpoints/invoice/_gateReadsReference');

// getPaymentsByCustomerID / getWriteOffsByCustomerID read every client's statement gate through ONE
// gate relation. They must return exactly what the frozen per-client OR-chain reference returns, on
// the same REPEATABLE READ READ ONLY snapshot, through the scoped views of each billing entity.
//
// Data: two businesses under account 1 share clients A-J, each with its own statement for B and its
// own ledger rows. Every client has rows on both sides of each boundary, the newest-first insert order
// makes primary-key order disagree with created_at order, and rows tie with the statement to the
// microsecond. B's statement in the default business is created at .500500: only the row at .500501
// qualifies through the statement gate (a JS Date would truncate the parent to .500 and re-select
// .500499 and .500500).
describe('payments / write-offs statement-gate reads equal the frozen per-client reference', function () {
   this.timeout(300000);
   const s = new Scenario();
   const READ_ONLY = { isolationLevel: 'repeatable read', readOnly: true };
   const TIMES = ['2026-11-09 23:59:59.999999', '2026-11-10 00:00:00.000000', '2026-11-10 12:00:00.000000', '2026-11-10 12:00:00.499999',
      '2026-11-10 12:00:00.500000', '2026-11-10 12:00:00.500499', '2026-11-10 12:00:00.500500', '2026-11-10 12:00:00.500501',
      '2026-11-10 12:00:00.999999', '2026-11-11 08:00:00.000000'];
   const KEYS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
   const clients = {};
   const businesses = {};   // first (default business) and second: { id, statementId, rows: { A: { p, w, ... } } }
   let boundary;            // 2026-11-10 12:00:00.500 as the Date pg hands back and binds symmetrically
   const options = () => ({ billingDate: today(), workThroughDate: today() });

   // Newest time first, so primary-key order disagrees with created_at order.
   async function seed(entityId, customer, statementId, base) {
      const out = { p: [], w: [], tieP: [], tieW: [], deferred: [], vetoed: [] };
      const payment = (at, amount, more = {}) => s.db('customer_payments').insert({ account_id: 1, billing_entity_id: entityId, customer_id: customer,
         payment_date: '2026-11-10', payment_amount: amount, form_of_payment: 'Check', created_by_user_id: 1, created_at: at, ...more }).returning('payment_id');
      const writeOff = (at, amount, more = {}) => s.db('customer_writeoffs').insert({ account_id: 1, billing_entity_id: entityId, customer_id: customer,
         writeoff_date: '2026-11-10', writeoff_amount: amount, transaction_type: 'Writeoff', writeoff_reason: 'Gate scenario', created_by_user_id: 1, created_at: at, ...more }).returning('writeoff_id');
      for (const [i, at] of [...TIMES.entries()].reverse()) {
         const [p] = await payment(at, -(base + i), { customer_invoice_id: statementId && i === 8 ? statementId : null });
         const [w] = await writeOff(at, -(base + i), { customer_invoice_id: statementId && i % 2 ? statementId : null });
         out.p[i] = p.payment_id; out.w[i] = w.writeoff_id;
      }
      return out;
   }
   // A draw payment whose linked charge is unbilled: in the period it is picked up by the deferred
   // branch even before the gate; a charge still in the future vetoes it.
   async function linkedPayment(c, created, chargeDate) {
      const retainer = await s.retainer(c, 100);
      const job = await s.job(c);
      await s.db('customer_transactions').insert({ account_id: 1, customer_id: c.id, customer_job_id: job.customer_job_id, retainer_id: retainer.retainer_id,
         logged_for_user_id: 3, general_work_description_id: 1, transaction_date: chargeDate, transaction_type: 'Charge', quantity: 1, unit_cost: 10,
         total_transaction: 10, is_transaction_billable: true, is_excess_to_subscription: false, created_by_user_id: 1 });
      const [p] = await s.db('customer_payments').insert({ account_id: 1, customer_id: c.id, payment_date: '2026-11-10', payment_amount: -7, form_of_payment: 'Check',
         created_by_user_id: 1, created_at: created, note: `Draw [retainer_draw:${retainer.retainer_id}]` }).returning('payment_id');
      return p.payment_id;
   }
   const statement = async (entityId, c, number, createdAt) => (await s.db('customer_invoices').insert({ account_id: 1, billing_entity_id: entityId, customer_id: c.id,
      customer_info_id: c.info.customer_info_id, invoice_number: number, invoice_date: '2026-11-10', due_date: '2026-11-25', beginning_balance: 0, total_charges: 10,
      total_payments: 0, total_write_offs: 0, total_retainers: 0, total_amount_due: 10, remaining_balance_on_invoice: 10, is_invoice_paid_in_full: false,
      created_by_user_id: 1, created_at: createdAt }).returning('customer_invoice_id'))[0].customer_invoice_id;

   before(async () => {
      await s.boot();
      boundary = (await s.db.raw("select '2026-11-10 12:00:00.5'::timestamp as t")).rows[0].t;
      const base = await s.db('billing_entities').where({ account_id: 1, is_default: true }).first();
      const second = ok(await s.post('/billing-entities', { name: 'Gate Second', legal_name: 'Gate Second LLC', invoice_prefix: 'GSB', reason: 'Gate reads' })).entity;
      for (const key of KEYS) clients[key] = await s.customer(`Gate ${key}`);
      businesses.first = { id: base.billing_entity_id, base: 0, statementFrom: 7, rows: {} };    // statement .500500: .500501 and later
      businesses.second = { id: second.billing_entity_id, base: 100, statementFrom: 9, rows: {} }; // statement .999999: only the next day
      businesses.first.statementId = await statement(businesses.first.id, clients.B, 'GATE-1', '2026-11-10 12:00:00.500500');
      businesses.second.statementId = await statement(businesses.second.id, clients.B, 'GATE-2', '2026-11-10 12:00:00.999999');
      for (const b of Object.values(businesses)) {
         for (const key of KEYS) {
            b.rows[key] = await seed(b.id, clients[key].id, key === 'B' ? b.statementId : null, b.base);
         }
      }
      // Clients with rows in a business but no statement there are A, C-J. I has no statement at all.
      // Rows tying on created_at (A): primary key breaks the tie.
      const first = businesses.first.rows.A;
      for (let n = 0; n < 2; n++) {
         first.tieP.push((await s.db('customer_payments').insert({ account_id: 1, billing_entity_id: businesses.first.id, customer_id: clients.A.id, payment_date: '2026-11-10',
            payment_amount: -3, form_of_payment: 'Check', created_by_user_id: 1, created_at: TIMES[6] }).returning('payment_id'))[0].payment_id);
         first.tieW.push((await s.db('customer_writeoffs').insert({ account_id: 1, billing_entity_id: businesses.first.id, customer_id: clients.A.id, writeoff_date: '2026-11-10',
            writeoff_amount: -3, transaction_type: 'Writeoff', writeoff_reason: 'Gate tie', created_by_user_id: 1, created_at: TIMES[6] }).returning('writeoff_id'))[0].writeoff_id);
      }
      const rows = businesses.first.rows;
      rows.B.deferred.push(await linkedPayment(clients.B, '2026-11-09 08:00:00', ago(1)));
      rows.D.deferred.push(await linkedPayment(clients.D, '2026-11-08 08:00:00', ago(1)));
      rows.C.vetoed.push(await linkedPayment(clients.C, '2026-11-11 09:00:00', dayjs(today()).add(10, 'day').format('YYYY-MM-DD')));
   });
   after(() => s.close());

   const inBusiness = (business, work) => scope.run(business.id, () => s.appDb.transaction(work, READ_ONLY));
   const other = business => (business === businesses.first ? businesses.second : businesses.first);
   const id = key => clients[key].id;
   const pad = value => String(value).padStart(String(value).length + 2, '0');
   const sorted = (rows, key) => [...rows].sort((a, b) => a[key] - b[key]);
   const numeric = (a, b) => a - b;

   // Markers as the grid builds them, one per gate kind. B's is the real one the scoped view finds.
   async function markersFor(trx, business) {
      const markers = await invoiceService.getLastInvoiceMarkersByCustomerID(trx, 1, KEYS.map(id));
      expect(markers[id('B')], 'the scoped view finds this business statement').to.include({ customer_invoice_id: business.statementId });
      expect(Object.keys(markers), 'no other client has a statement').to.deep.equal([String(id('B'))]);
      Object.assign(markers, {
         [id('C')]: { created_at: boundary, invoice_date: null },                                                             // after_ts
         [id('D')]: '2026-11-10',                                                                                              // on_or_after (string)
         [id('E')]: { customer_invoice_id: business.statementId, created_at: null, invoice_date: '2026-11-10' },               // on_or_after (date)
         [id('F')]: { customer_invoice_id: 2147000000, created_at: boundary, invoice_date: '2026-11-10' },                     // marker invoice does not exist
         [id('G')]: { customer_invoice_id: 5 },                                                                                // none
         [id('H')]: boundary,                                                                                                  // on_or_after (Date)
         [id('I')]: null,
         [id('J')]: { customer_invoice_id: other(business).statementId, created_at: boundary, invoice_date: '2026-11-10' }     // the other business's statement
      });
      return markers;
   }

   const sameRows = (actual, expected, key, label) => {
      expect(Object.keys(actual).sort(), `${label} clients`).to.deep.equal(Object.keys(expected).sort());
      for (const client of Object.keys(expected)) {
         expect(sorted(actual[client], key), `${label} client ${client}`).to.deep.equal(sorted(expected[client], key));
         expect(new Set(actual[client].map(r => r[key])).size, `${label} client ${client} has no duplicate`).to.equal(actual[client].length);
      }
   };
   // Both implementations on the same snapshot: same rows per client, same columns and values.
   async function compare(trx, list, markers, label) {
      const expectedPayments = await reference.getPaymentsByCustomerID(trx, 1, list, markers, options());
      const payments = await invoiceService.getPaymentsByCustomerID(trx, 1, list, markers, options());
      sameRows(payments, expectedPayments, 'payment_id', `${label} payments`);
      const expectedWriteOffs = await reference.getWriteOffsByCustomerID(trx, 1, list, markers);
      const writeOffs = await invoiceService.getWriteOffsByCustomerID(trx, 1, list, markers);
      sameRows(writeOffs, expectedWriteOffs, 'writeoff_id', `${label} write-offs`);
      return { payments, writeOffs, expectedPayments, expectedWriteOffs };
   }
   const idsOf = (rows, key) => (rows || []).map(r => r[key]).sort(numeric);
   // Only the rows this spec seeded: creating the retainers for the draw payments may add rows of its own.
   const seededIds = (business, key, kind) => {
      const r = business.rows[key];
      return new Set(kind === 'p' ? [...r.p, ...r.tieP, ...r.deferred, ...r.vetoed] : [...r.w, ...r.tieW]);
   };
   const mine = (rows, business, key, kind) => idsOf(rows, kind === 'p' ? 'payment_id' : 'writeoff_id').filter(x => seededIds(business, key, kind).has(x));

   // What each business's gate keeps, by the rules above and the seeded times.
   const FROM = business => ({ A: 0, B: business.statementFrom, C: 5, D: 1, E: 1, G: 0, H: 4, I: 0 }); // I: null marker, all rows. F, J: nothing
   const wanted = (business, key, kind) => {
      const r = business.rows[key];
      const from = FROM(business)[key];
      const rows = kind === 'p' ? r.p : r.w;
      return [...(from == null ? [] : rows.slice(from)), ...(key === 'A' ? (kind === 'p' ? r.tieP : r.tieW) : []), ...(kind === 'p' ? r.deferred : [])].sort(numeric);
   };

   it('matches the frozen reference for every gate kind, in both businesses, whatever the list looks like', async () => {
      for (const business of Object.values(businesses)) {
         await inBusiness(business, async trx => {
            const markers = await markersFor(trx, business);
            const all = KEYS.map(id);
            for (const [name, list] of [['numbers', all], ['strings', all.map(String)], ['reversed', [...all].reverse()], ['subset', [id('A'), id('B'), id('H')]], ['one', [id('B')]]]) {
               await compare(trx, list, markers, `business ${business.id} ${name}`);
            }
         });
      }
   });

   it('keeps exactly the rows after each boundary (same second, microsecond ties), and only this business’s', async () => {
      for (const business of Object.values(businesses)) {
         await inBusiness(business, async trx => {
            const markers = await markersFor(trx, business);
            const { payments, writeOffs } = await compare(trx, KEYS.map(id), markers, `business ${business.id}`);
            for (const key of KEYS) {
               expect(mine(payments[id(key)], business, key, 'p'), `business ${business.id} ${key} payments`).to.deep.equal(wanted(business, key, 'p'));
               expect(mine(writeOffs[id(key)], business, key, 'w'), `business ${business.id} ${key} write-offs`).to.deep.equal(wanted(business, key, 'w'));
               // Nothing of the other business, even for the shared client.
               const foreignP = seededIds(other(business), key, 'p'), foreignW = seededIds(other(business), key, 'w');
               for (const row of payments[id(key)] || []) expect(foreignP.has(row.payment_id), `${key} payment ${row.payment_id} belongs to the other business`).to.equal(false);
               for (const row of writeOffs[id(key)] || []) expect(foreignW.has(row.writeoff_id), `${key} write-off ${row.writeoff_id} belongs to the other business`).to.equal(false);
            }
            // B: the statement gate keeps ONLY the row after the parent at microsecond precision.
            const b = business.rows.B;
            expect(idsOf(payments[id('B')], 'payment_id').filter(x => b.p.includes(x)), 'B payments after the statement').to.deep.equal(b.p.slice(business.statementFrom).sort(numeric));
            if (business === businesses.first) {
               // .500499 and .500500 (the statement itself) are out; .500501 is the first row after it.
               // Separate assertions: chai's `not` would carry through a chained `.and.include`.
               const bw = idsOf(writeOffs[id('B')], 'writeoff_id');
               expect(bw).to.not.include(b.w[5]); expect(bw).to.not.include(b.w[6]); expect(bw).to.include(b.w[7]);
               const bp = idsOf(payments[id('B')], 'payment_id');
               expect(bp).to.not.include(b.p[5]); expect(bp).to.not.include(b.p[6]); expect(bp).to.include(b.p[7]);
            }
            // F's missing marker invoice and J's marker naming the other business's statement return nothing.
            expect(payments[id('F')]).to.equal(undefined);
            expect(writeOffs[id('F')]).to.equal(undefined);
            expect(payments[id('J')], 'a marker naming the other business’s statement matches nothing').to.equal(undefined);
            // I's null marker is a `none` gate: exactly its ten seeded rows of this business, no more.
            expect(idsOf(payments[id('I')], 'payment_id'), `business ${business.id} I payments`).to.deep.equal([...business.rows.I.p].sort(numeric));
            expect(idsOf(writeOffs[id('I')], 'writeoff_id'), `business ${business.id} I write-offs`).to.deep.equal([...business.rows.I.w].sort(numeric));
            if (business === businesses.first) expect(idsOf(payments[id('C')], 'payment_id')).to.not.include(business.rows.C.vetoed[0]);
         });
      }
   });

   it('a client listed twice as the same integer (7 and "007") keeps the union of its gates and no row twice', async () => {
      for (const business of Object.values(businesses)) {
         await inBusiness(business, async trx => {
            const markers = await markersFor(trx, business);
            // The padded spelling has its own (weaker) markers: the old OR chain qualified a row if EITHER branch did.
            markers[pad(id('B'))] = '2026-11-11';
            markers[pad(id('C'))] = '2026-11-10';
            const list = [id('A'), pad(id('A')), id('B'), pad(id('B')), id('C'), pad(id('C')), pad(id('H')), id('H'), id('F'), pad(id('F'))];
            for (const order of [list, [...list].reverse()]) {
               const { payments, writeOffs } = await compare(trx, order, markers, `business ${business.id} duplicate spellings`);
               // C: after_ts (.500) union on_or_after (>= 2026-11-10) is the wider one.
               const c = business.rows.C;
               expect(idsOf(writeOffs[id('C')], 'writeoff_id')).to.deep.equal([...c.w.slice(1)].sort(numeric));
               expect(idsOf(payments[id('C')], 'payment_id').filter(x => c.p.includes(x))).to.deep.equal([...c.p.slice(1)].sort(numeric));
               // B: the statement gate union the later date is still the statement gate (index 9 is inside it).
               expect(idsOf(writeOffs[id('B')], 'writeoff_id')).to.deep.equal(business.rows.B.w.slice(business.statementFrom).sort(numeric));
               // A's padded spelling has no marker: a `none` gate, so every row, once.
               expect(idsOf(writeOffs[id('A')], 'writeoff_id')).to.deep.equal(wanted(business, 'A', 'w'));
               // F: a missing marker invoice alone matches nothing, but the padded spelling is `none`, so every row, once.
               expect(idsOf(writeOffs[id('F')], 'writeoff_id')).to.deep.equal([...business.rows.F.w].sort(numeric));
            }
         });
      }
   });

   it('an empty client list is unrestricted by client, as before: the account filter and the payment veto still apply', async () => {
      for (const business of Object.values(businesses)) {
         await inBusiness(business, async trx => {
            const { payments, writeOffs, expectedPayments, expectedWriteOffs } = await compare(trx, [], {}, `business ${business.id} empty list`);
            expect(Object.keys(expectedPayments).length, 'the reference returns the account rows').to.be.greaterThan(5);
            expect(Object.keys(expectedWriteOffs).length).to.be.greaterThan(5);
            expect(idsOf(payments[id('A')], 'payment_id')).to.include.members(business.rows.A.p);
            expect(idsOf(writeOffs[id('A')], 'writeoff_id')).to.include.members(business.rows.A.w);
            // The veto holds with no client list too.
            for (const vetoed of businesses.first.rows.C.vetoed) expect(idsOf(payments[id('C')], 'payment_id')).to.not.include(vetoed);
         });
      }
   });

   it('reads each table in ONE statement, in customer, created_at, primary-key order', async () => {
      for (const business of Object.values(businesses)) {
         await inBusiness(business, async trx => {
            const markers = await markersFor(trx, business);
            const list = KEYS.map(id);
            // Every scoped read first sets the audit context (src/utils/auditContext.js: two set_config
            // statements). Leave out exactly those two; anything else is an application statement, so a
            // fallback or split query would still show.
            const CONTEXT = [/^SELECT set_config\('app\.actor_user_id'/, /^SELECT set_config\('app\.billing_entity_id'/];
            const sql = [];
            trx.on('query', q => sql.push(q.sql));
            const applicationStatements = async read => {
               sql.length = 0;
               const result = await read();
               const context = sql.filter(text => CONTEXT.some(re => re.test(text)));
               expect(context.length, 'at most the two context statements are set aside').to.be.at.most(2);
               return { result, statements: sql.filter(text => !CONTEXT.some(re => re.test(text))) };
            };
            const read = await applicationStatements(() => invoiceService.getPaymentsByCustomerID(trx, 1, list, markers, options()));
            const readOffs = await applicationStatements(() => invoiceService.getWriteOffsByCustomerID(trx, 1, list, markers));
            const payments = read.result, writeOffs = readOffs.result;
            expect(read.statements, 'payments application statements').to.have.length(1);
            expect(readOffs.statements, 'write-off application statements').to.have.length(1);

            const stamp = async (table, key) => Object.fromEntries((await trx(table).select(key, trx.raw('created_at::text AS at'))).map(r => [r[key], r.at]));
            const paymentAt = await stamp('customer_payments', 'payment_id');
            const writeOffAt = await stamp('customer_writeoffs', 'writeoff_id');
            const ordered = (rows, key, at) => rows.every((r, i) => i === 0 || at[rows[i - 1][key]] < at[r[key]] || (at[rows[i - 1][key]] === at[r[key]] && rows[i - 1][key] < r[key]));
            for (const rows of Object.values(payments)) expect(ordered(rows, 'payment_id', paymentAt), 'payments order').to.equal(true);
            for (const rows of Object.values(writeOffs)) expect(ordered(rows, 'writeoff_id', writeOffAt), 'write-offs order').to.equal(true);
            if (business === businesses.first) {
               const tied = payments[id('A')].filter(r => business.rows.A.tieP.includes(r.payment_id)).map(r => r.payment_id);
               expect(tied, 'equal created_at: primary key ascending').to.deep.equal([...business.rows.A.tieP].sort(numeric));
            }
         });
      }
   });
});
