'use strict';
const assert=require('assert').strict;
const { DatabaseSync } = require('node:sqlite');
const report = require('../../../src/endpoints/payments/receivables-report');
const {buildStubDb}=require('../billingReview/_stubDb');
const ledger=require('../../../src/endpoints/payments/receipt-ledger');
const {readMany}=require('../../../src/endpoints/payments/receipt-balances');
const {create}=require('../../../src/endpoints/payments/receipts-service');

const scope={accountId:1,customerId:2,entityId:3},base=ledger.base(scope);
const first='2020-01-01',derived='2020-02-01';
const timestamp=d=>d+'T12:00:00.000Z';
const invoice={...base,customer_invoice_id:8,invoice_number:'I8',invoice_date:first,created_at:timestamp(first),total_charges:100,remaining_balance_on_invoice:100};
const obligation={...base,obligation_id:'11',original_invoice_id:8,obligation_date:first,effective_date:first,created_at:timestamp(derived),
   amount:'100.00',source_kind:'legacy_reconstructed',source_key:'legacy/2/3/0'};
const payment={...base,obligation_id:'11',application_id:'12',receipt_id:'7',effective_date:'2020-01-10',created_at:timestamp('2020-02-02'),direction:1,amount:'60.00'};
const reversal={...payment,application_id:'13',direction:-1,reversal_of:'12',effective_date:'2020-01-20',created_at:timestamp('2020-02-03')};
function fixture({sources=[invoice],obligations=[obligation],apps=[payment,reversal],lots=[]}={}){
   return buildStubDb({
      customers:[base],customer_invoices:[invoice],
      invoice_statement_members:[{account_id:1,table_name:'customer_invoices',record_id:8,invoice_id:8}],
      invoice_issues:[{account_id:1,invoice_id:8,invoice_number:'I8'}],'public.billing_entities':[{...base,active:true}],
      ar_derivations:[{...base,as_of:derived,created_at:timestamp(derived),manifest:{sources}}],
      ar_obligations:obligations,ar_applications:apps,client_credit_lots:lots
   },sql=>sql.includes('AS cutoff')?{rows:[{cutoff:timestamp('2021-01-01')}]}:undefined);
}
async function receive(db,date,amount){
   const state=await ledger.read(db,scope);
   return create(db,{...scope,actorId:4,key:'10000000-0000-4000-8000-000000000001',body:{
      customerId:2,entityId:3,date,method:'cash',amount,ledgerFingerprint:state.ledgerFingerprint,allocations:[{obligationId:'11',amount}]
   }});
}
describe('backdated receipt allocations',()=>{
   it('refuses a second receipt dated while an issued obligation was paid in full',async()=>{
      const issued={...obligation,source_kind:'issued_charges',source_key:'issue/8'};
      const db=fixture({obligations:[issued],apps:[payment,reversal].map(a=>({...a,amount:'100.00'}))});
      await assert.rejects(receive(db,'2020-01-15','1.00'),e=>e.statusCode===409 && /2020-01-15/.test(e.message));
      assert.equal((await db('payment_receipts')).length,0);
   });
   for(const date of ['2020-01-09','2020-01-10','2020-01-19'])it('refuses an intervening overpayment for a receipt dated '+date,async()=>{
      const db=fixture();
      await assert.rejects(receive(db,date,'40.01'),e=>e.statusCode===409 && /hold the remainder as credit/i.test(e.message));
      assert.equal((await db('payment_receipts')).length,0);
      assert.equal((await db('ar_applications')).length,2);
   });
   for(const [date,amount] of [['2020-01-09','40.00'],['2020-01-20','100.00']]){
      it(`accepts the available ${amount} on ${date} at the actual receipt date`,async()=>{
         const db=fixture(),result=await receive(db,date,amount);
         assert.equal(result.applied,amount);
         assert.equal(result.receipt.receipt_date,date);
         assert.equal(result.applications[0].effective_date,date);
         assert.equal((await db('customer_payments'))[0].payment_amount,-Number(amount));
      });
   }
   it('refuses debt already paid in the legacy snapshots and reopened before derivation',async()=>{
      const snapshot=(day,remaining)=>({...invoice,customer_invoice_id:day,parent_invoice_id:8,created_at:timestamp('2020-01-'+day),remaining_balance_on_invoice:remaining});
      const db=fixture({sources:[invoice,snapshot(12,0),snapshot(20,100)],apps:[]});
      await assert.rejects(receive(db,'2020-01-11','1.00'),e=>e.statusCode===409 && /2020-01-12/.test(e.message));
   });
});

describe('historical AR from both receipt readers',()=>{
   for(const [asOf,known,expected] of [
      ['2020-01-09','2020-02-04',10000],['2020-01-10','2020-02-04',4000],
      ['2020-01-19','2020-02-04',4000],['2020-01-20','2020-02-04',10000],
      ['2020-01-20','2020-01-31',10000],['2020-01-20','2020-02-01',10000],
      ['2020-01-20','2020-02-02',4000],['2020-02-01','2020-02-04',10000]
   ])it(`shows ${expected} cents on ${asOf} as known on ${known}`,async()=>{
      const db=fixture(),cutoff={asOf,recordedThrough:timestamp(known)};
      const single=await ledger.read(db,scope,cutoff);
      const batch=await readMany(db,{...scope,customerIds:[2]},cutoff);
      for(const state of [single,batch[2]]){
         assert.equal(state.billedCents,expected);
         assert.equal(state.obligations[0].openCents,expected);
      }
   });
   it('matches the original invoice across a change in reconstructed row order and excludes held cash',async()=>{
      const earlier={...invoice,customer_invoice_id:5,invoice_date:'2019-12-01',created_at:timestamp('2019-12-01'),total_charges:20,remaining_balance_on_invoice:20};
      const db=fixture({sources:[earlier,{...invoice,remaining_balance_on_invoice:120}],lots:[
         {...base,credit_id:'9',origin_receipt_id:'7',kind:'held_receipt',amount:'15.00',effective_date:payment.effective_date,created_at:payment.created_at}
      ]});
      const cutoff={asOf:'2020-01-10',recordedThrough:timestamp('2020-02-04')};
      for(const state of [await ledger.read(db,scope,cutoff),(await readMany(db,{...scope,customerIds:[2]},cutoff))[2]]){
         assert.deepEqual(state.obligations.map(o=>[o.original_invoice_id,o.openCents]),[[5,2000],[8,4000]]);
         assert.equal(state.billedCents,6000);
         assert.equal(state.credits[0].availableCents,1500);
      }
   });
});

describe('standalone legacy cash on the customer statement', () => {
   it('lists the payment once alongside converted receipts, until its NSF is effective and recorded', async () => {
      const base = { account_id: 1, customer_id: 2, billing_entity_id: 3 };
      const date = '2025-01-10', bounced = '2025-01-15', recorded = '2025-01-16T10:00:00Z';
      const payment = { ...base, payment_id: 8, payment_amount: -40, payment_date: date, created_at: date, form_of_payment: 'Cash' };
      const app = { ...base, obligation_id: 1, application_id: 1, compatibility_payment_id: 8, amount: 40,
         direction: 1, effective_date: date, created_at: date };
      const tables = {
         'public.billing_entities': [base],
         ar_derivations: [{ ...base, as_of: '2025-01-01', created_at: '2025-01-01' }],
         ar_obligations: [{ ...base, obligation_id: 1, original_invoice_id: 4, effective_date: date, created_at: date,
            obligation_date: date, amount: 100, source_kind: 'legacy_reconstructed' }],
         ar_applications: [app, { ...app, application_id: 2, reversal_of: 1, direction: -1, effective_date: bounced, created_at: recorded }],
         customer_invoices: [{ ...base, customer_invoice_id: 4, invoice_number: 'INV-4', invoice_date: date,
            remaining_balance_on_invoice: 60, created_at: date }, { ...base, customer_invoice_id: 5, parent_invoice_id: 4,
            remaining_balance_on_invoice: 100, invoice_date: date, created_at: recorded }],
         customer_payments: [payment, { ...payment, payment_id: 7, payment_amount: -20 },
            { ...payment, payment_id: 9, payment_amount: 40, payment_date: bounced, created_at: recorded, note: '[reversal of payment #8] NSF' },
            { ...payment, payment_id: 10, retainer_id: 12 }, { ...payment, payment_id: 11, form_of_payment: 'Receipt application' }],
         payment_receipts: [{ ...base, receipt_id: 3, amount: 20, receipt_date: date, method: 'cash', created_at: date,
            source_key: 'legacy-payment/7', source_kind: 'legacy_derived' }],
         receipt_events: []
      };
      // Execute the report's cash query against the same fixture as the AR reader.
      // UTC timestamps in this in-memory SQL database already compare as ISO strings.
      const sql = new DatabaseSync(':memory:');
      try {
         sql.function('split_part', (value, separator, index) => value?.split(separator)[index - 1] ?? null);
         const columns = {
            payment_receipts: 'receipt_id account_id customer_id billing_entity_id amount receipt_date method reference source_kind source_key reason created_by created_at',
            ar_applications: 'account_id compatibility_payment_id receipt_id credit_id',
            customer_payments: 'payment_id account_id customer_id billing_entity_id payment_amount payment_date created_at form_of_payment payment_reference_number created_by_user_id retainer_id note',
            receipt_events: 'account_id receipt_id kind effective_date created_at'
         };
         for (const [table, names] of Object.entries(columns)) {
            const fields = names.split(' ');
            sql.exec(`CREATE TABLE ${table} (${fields.map(f => f.endsWith('_id') ? f + ' INTEGER' : f).join(',')})`);
            const insert = sql.prepare(`INSERT INTO ${table} VALUES (${fields.map(() => '?').join(',')})`);
            for (const row of tables[table]) insert.run(...fields.map(f => row[f] ?? null));
         }
         const db = buildStubDb(tables, (query, bindings) => {
            if (!query.includes('FROM payment_receipts')) return;
            const compatible = query.replaceAll('::timestamptz', '').replaceAll('::text', '').replaceAll(' AS timestamptz)', ' AS text)');
            return { rows: sql.prepare(compatible).all(bindings) };
         });
         for (const [asOf, recordedThrough, snapshotId, ids] of [
            [date, recorded, 4, ['legacy-payment/7', 'legacy-payment/8']],
            [bounced, '2025-01-16T09:59:59Z', 4, ['legacy-payment/7', 'legacy-payment/8']],
            [bounced, recorded, 5, ['legacy-payment/7']]
         ]) {
            const { sections: [section] } = await report.read(db, 1, 2, { start: date, asOf, recordedThrough });
            assert.deepEqual(section.receipts.map(r => r.source_key).sort(), ids);
            const standalone = section.receipts.find(r => r.source_key === 'legacy-payment/8');
            if (standalone) assert.deepEqual([standalone.method, Number(standalone.amount)], ['cash', 40]);
            const invoice = await db('customer_invoices').where({ customer_invoice_id: snapshotId }).first();
            assert.equal(section.billed_balance, invoice.remaining_balance_on_invoice);
            assert.equal(section.obligations[0].openCents, invoice.remaining_balance_on_invoice * 100);
         }
      } finally { sql.close(); }
   });
});
