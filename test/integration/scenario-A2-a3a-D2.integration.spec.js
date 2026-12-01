'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const dayjs=require('dayjs');
const {today,money}=require('./_scenario');

describe('A2 a3a-D2 payment dated in the future',function(){
 this.timeout(180000);let s;
 const views=async c=>{
  const p=await s.preview(c),row=await s.aging(c),open=await s.openState(c);
  return {engine:money(p.outstandingInvoices.outstandingInvoiceTotal),ar:row?money(row.total_outstanding):0,obligations:open.billedCents/100};
 };
 const paymentRows=c=>s.db('customer_payments').where({account_id:s.account,customer_id:c.id})
  .select('payment_id','payment_amount',s.db.raw("to_char(payment_date,'YYYY-MM-DD') AS day"));
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});

 it('a3a-D2: creating, editing or approving a future $500 payment is refused or leaves all current balances consistent',async()=>{
  const now=today(),future=dayjs(now).add(14,'day').format('YYYY-MM-DD');
  const create=await s.customer('A2 D2 create'),edit=await s.customer('A2 D2 edit'),approve=await s.customer('A2 D2 approve');
  const createInv=await s.invoice(create,500),editInv=await s.invoice(edit,1500),approveInv=await s.invoice(approve,500);
  const dateEdit=await s.customer('A2 D2 date-only edit'),dateInv=await s.invoice(dateEdit,1000);
  const createUrl=`/payments/createPayment/${s.base}`;
  const form=(c,invoice,amount,date)=>s.payment(c,amount,{transactionDate:date,selectedInvoiceID:invoice.customer_invoice_id});

  // Ordinary, unsplit payment on the latest snapshot. $500 remains available for the replacement
  // application. Changing $1,000 to $500 makes a stale application observable in today's balances.
  ok(await s.post(createUrl,{payment:form(edit,editInv,1000,now)}));
  const existing=await paymentRows(edit);
  expect(existing).to.have.length(1);
  expect(existing[0].day).to.equal(now);
  expect(money(existing[0].payment_amount)).to.equal(-1000);
  const paymentID=existing[0].payment_id;
  // Editing only the date goes through dateChanged even when amountDelta is zero.
  ok(await s.post(createUrl,{payment:form(dateEdit,dateInv,500,now)}));
  const settled=await paymentRows(dateEdit);
  expect(settled).to.have.length(1);
  expect(settled[0].day).to.equal(now);
  expect(money(settled[0].payment_amount)).to.equal(-500);
  const [pending]=await s.db('customer_payments_processed').insert({account_id:s.account,customer_id:approve.id,
   billing_entity_id:s.entity,created_by_user_id:s.admin,customer_name:approve.name,payment_amount:500,payment_date:future,source_file:'A2-D2-pending.pdf',
   form_of_payment:'Check',is_payment_processed:false,deleted:false}).returning('payment_id');

  const cases=[
   {route:'create',client:create,before:[],post:()=>s.post(createUrl,{payment:form(create,createInv,500,future)})},
   {route:'date-only update',client:dateEdit,before:settled,post:()=>s.put(`/payments/updatePayment/${s.base}`,
    {payment:{paymentID:settled[0].payment_id,unitCost:500,transactionDate:future}})},
   {route:'date and amount update',client:edit,before:existing,post:()=>s.put(`/payments/updatePayment/${s.base}`,{payment:{paymentID,unitCost:500,transactionDate:future}})},
   {route:'approve',client:approve,before:[],post:()=>s.post(`/pending-payments/approve/${s.base}`,
    {pendingPaymentId:pending.payment_id,payment:form(approve,approveInv,500,future)})}
  ];
  const balances=billed=>({engine:billed,ar:billed,obligations:billed});
  for(const {client,before} of cases){
   expect(await views(client),client.name).to.deep.equal(balances(500));
   expect(await paymentRows(client),client.name).to.deep.equal(before);
  }

  // Exercise and check every route even if another has already exhibited the divergence.
  const failures=[];
  for(const {route,client,before,post} of cases){
   const res=await post();
   try{
    if(res.status===400){
     expect(Number(res.body.status)).to.equal(400);
     expect(String(res.body.message)).to.match(/future|today|later than|after.*date/i);
     expect(await paymentRows(client),'refusal preserves the original payment state').to.deep.equal(before);
     expect(await views(client),'refusal preserves balances').to.deep.equal(balances(500));
     continue;
    }
    ok(res,route);
    const rows=await paymentRows(client);
    expect(rows).to.have.length(1);
    expect(rows[0].day).to.equal(future);
    expect(money(rows[0].payment_amount)).to.equal(-500);
    if(before.length)expect(rows[0].payment_id,'edited the existing row').to.equal(before[0].payment_id);

    const current=await views(client);
    expect(current,'current balances').to.deep.equal(balances(current.engine));
    const audit=await s.audit(client);
    expect(money(audit.outstanding_invoices),'Account Audit billed balance').to.equal(current.engine);
    expect(money(audit.balance_difference),'Account Audit difference').to.equal(0);
    expect(audit.discrepancies.filter(d=>d.severity!=='info'),'Account Audit findings').to.deep.equal([]);

    await s.work(client,await s.job(client),10,{entityId:s.entity});
    const finalized=await s.finalize([client],{entityId:s.entity,allowSameDayRebill:true});
    expect(finalized.committedInvoices).to.have.length(1);
    const committed=await s.db('customer_invoices').where({customer_invoice_id:finalized.committedInvoices[0].customer_invoice_id,account_id:s.account}).first();
    expect(committed.customer_id).to.equal(client.id);
    const end=await views(client);
    expect(end,'balances after finalize').to.deep.equal(balances(end.engine));
   }catch(error){
    if(error.name!=='AssertionError')throw error;
    failures.push(`${route}: ${error.message}`);
   }
  }
  expect(failures,'future-payment outcomes by route').to.deep.equal([]);
 });
});
