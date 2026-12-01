'use strict';
const {A2Scenario,expect}=require('./_a2-account');
const ar=require('../../src/endpoints/accountsReceivable/accounts-receivable-service');
const {today}=require('./_scenario');
const dayjs=require('dayjs');

// Both writes use their real created_at defaults in a Phoenix session. Historical AR reads
// their committed state at two UTC knowledge cutoffs with the same effective reporting date.
describe('A2 a3b-D8 recorded-through visibility when the database time zone is America/Phoenix',function(){
 this.timeout(180000);let s;
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3b-D8: historical AR shows a Phoenix-written invoice and $200 last payment only after their UTC write time',async()=>{
  const payer=await s.customer('A2 D8 payment clock'),issued=await s.customer('A2 D8 invoice clock');
  const asOf=today(),prior=dayjs(asOf).subtract(2,'day').format('YYYY-MM-DD');
  const invoice=(c,number,date)=>({account_id:s.account,customer_id:c.id,customer_info_id:c.info.customer_info_id,
   billing_entity_id:s.entity,invoice_number:number,invoice_date:date,due_date:asOf,beginning_balance:0,total_charges:500,
   total_payments:0,total_write_offs:0,total_retainers:0,total_amount_due:500,remaining_balance_on_invoice:500,
   is_invoice_paid_in_full:false,created_by_user_id:s.admin});
  // This earlier invoice keeps the payer visible even when the later payment is unknown.
  await s.db('customer_invoices').insert({...invoice(payer,'A2-D8-OLD',prior),created_at:prior+' 12:00:00'});
  const phoenixTransaction=(db,fn)=>db.transaction(async trx=>{
   await trx.raw("SET LOCAL TIME ZONE 'America/Phoenix'");
   return fn(trx);
  });
  const written=await phoenixTransaction(s.db,async trx=>{
   const {zone,instant}=(await trx.raw("SELECT current_setting('TimeZone') AS zone, now() AS instant")).rows[0];
   expect(zone).to.equal('America/Phoenix');
   await trx('customer_invoices').insert(invoice(issued,'A2-D8-NEW',asOf));
   // An unallocated legacy payment has last-payment metadata without changing the billed invoice.
   await trx('customer_payments').insert({account_id:s.account,customer_id:payer.id,billing_entity_id:s.entity,
    created_by_user_id:s.admin,payment_date:asOf,payment_amount:-200,form_of_payment:'Check',
    payment_reference_number:'A2-D8-P1',is_transaction_billable:true,customer_invoice_id:null});
   return instant.getTime();
  });
  // Apply the same session setting to the reporting transaction, including its last-payment SQL.
  const reportDb={transaction:fn=>phoenixTransaction(s.appDb,fn)};
  const read=async cutoff=>{
   const {rows}=await ar.getAging(reportDb,s.account,{asOf,recordedThrough:new Date(cutoff).toISOString()});
   const payment=rows.find(r=>r.customer_id===payer.id),fresh=rows.find(r=>r.customer_id===issued.id);
   expect(payment,'the previously recorded $500 invoice stays visible at both cutoffs').to.exist;
   return {billed:payment.total_outstanding,lastDate:payment.last_payment_date==null?null:dayjs(payment.last_payment_date).format('YYYY-MM-DD'),
    lastAmount:payment.last_payment_amount??null,newInvoice:fresh?fresh.total_outstanding:null};
  };
  const before=await read(written-3600000),after=await read(written+3600000);
  expect({before,after}).to.deep.equal({
   before:{billed:500,lastDate:null,lastAmount:null,newInvoice:null},
   after:{billed:500,lastDate:asOf,lastAmount:200,newInvoice:500}
  });
 });
});
