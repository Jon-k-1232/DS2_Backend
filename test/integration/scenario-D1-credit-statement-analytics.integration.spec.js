'use strict';
const {PathScenario,expect}=require('./_path-matrix');
const {today}=require('./_scenario');
const service=require('../../src/endpoints/analytics/analytics-service');
// D1: a credit statement with no work lines and a $30 write-off must report gross 0,
// prebill concessions 30 and net -30, matching the stored statement and the ledger.
describe('D1 analytics reconcile with the ledger for zero-line credit statements',function(){
 this.timeout(180000);let s,e;
 const report=async client=>{const all=await s.db('customers').where({account_id:1}).pluck('customer_id');return service.getBillingPerformance(s.db,1,{year:Number(today().slice(0,4)),entityId:e,excludeIds:all.filter(i=>i!==client.id)});};
 const parent=client=>s.db('customer_invoices').where({customer_id:client.id}).whereNull('parent_invoice_id').first();
 before(async()=>{s=await new PathScenario().boot();e=(await s.db('billing_entities').where({account_id:1,is_default:true}).first()).billing_entity_id;});
 after(async()=>{if(s)await s.close();});
 for(const linked of [true,false])for(const showWriteOffs of [false,true])
  it(`${linked?'job-linked':'general'} $30 write-off, no unbilled work, showWriteOffs ${showWriteOffs}: gross 0, concessions 30, net -30`,async()=>{
   const c=await s.customer(`D1 credit ${linked?'job':'general'} ${showWriteOffs}`),j=await s.job(c);
   await s.writeoff(c,30,linked?{entityId:e,selectedJobID:j.customer_job_id}:{entityId:e});
   await s.finalize([c],{entityId:e},{includeCreditStatement:true,showWriteOffs});
   const i=await parent(c);
   // The ledger side: the statement itself is a $30 credit.
   expect(Number(i.total_charges)+Number(i.total_write_offs)).to.equal(-30);expect(Number(i.total_amount_due)).to.equal(-30);
   const r=await report(c);
   expect(r.totals).to.include({gross_billed:0,prebill_concessions:30,net_billed:-30,total_billed:-30,cohort_net_billed:-30,issued_statements:1});
   expect(r.cohorts[0]).to.include({gross_billed:0,prebill_concessions:30,net_billed:-30});
  });
 for(const linked of [true,false])for(const showWriteOffs of [false,true])
  it(`work lines $200 and a ${linked?'job-linked':'general'} $20 write-off, showWriteOffs ${showWriteOffs}: gross 200, concessions 20, net 180`,async()=>{
   const c=await s.customer(`D1 work ${linked?'job':'general'} ${showWriteOffs}`),j=await s.job(c);
   await s.work(c,j,200,{entityId:e,transactionType:'Time',quantity:2,unitCost:100});
   await s.writeoff(c,20,linked?{entityId:e,selectedJobID:j.customer_job_id}:{entityId:e});
   await s.finalize([c],{entityId:e},{showWriteOffs});
   const r=await report(c);
   expect(r.totals).to.include({gross_billed:200,prebill_concessions:20,net_billed:180,issued_statements:1});
  });
 it('work lines with no write-off are unchanged',async()=>{
  const c=await s.customer('D1 plain work'),j=await s.job(c);
  await s.work(c,j,200,{entityId:e,transactionType:'Time',quantity:2,unitCost:100});await s.finalize([c],{entityId:e});
  expect((await report(c)).totals).to.include({gross_billed:200,prebill_concessions:0,net_billed:200});
 });
});
