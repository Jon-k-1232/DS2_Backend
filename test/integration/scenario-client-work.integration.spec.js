'use strict';
const {PathScenario,expect,ok}=require('./_path-matrix');
const {today}=require('./_scenario');
const service=require('../../src/endpoints/analytics/analytics-service');

describe('Client work report against the real ledger',function(){
 this.timeout(180000);let s,e,billed,idle,url,year;
 const get=target=>s.request.get(target).set('Authorization','Bearer '+s.token());
 before(async()=>{
  s=await new PathScenario().boot();year=today().slice(0,4);
  e=(await s.db('billing_entities').where({account_id:1,is_default:true}).first()).billing_entity_id;
  // An internal-client name that the other analytics screens exclude by default.
  billed=await s.customer('LTDFH client work oracle');idle=await s.customer('Client work no activity');
  const job=await s.job(billed);
  await s.work(billed,job,200,{entityId:e,transactionType:'Time',quantity:2,unitCost:100});
  await s.writeoff(billed,200,{entityId:e,selectedJobID:job.customer_job_id});
  await s.finalize([billed],{entityId:e});
  const invoice=await s.db('customer_invoices').where({customer_id:billed.customer_id ?? billed.id}).whereNull('parent_invoice_id').first();
  expect(invoice).to.not.equal(undefined);
  await s.work(billed,job,100,{entityId:e,transactionType:'Time',quantity:1,unitCost:100});
  url=`/analytics/clientWork/1/1?customers=${billed.id},${idle.id}&start=${year}-01-01&end=${year}-12-31`;
 });
 after(async()=>{if(s)await s.close();});

 it('counts fully written-off hours and value, lists idle clients, and agrees with Billing Performance',async()=>{
  const report=ok(await get(url)).clientWork;
  const [row,empty]=[billed,idle].map(c=>report.clients.find(r=>r.customer_id===c.id));
  expect(row).to.include({hours:3,billable_hours:3,work_value:300,written_off:200,writeoff_prebill:200,billed:0});
  expect(empty).to.include({hours:0,work_value:0,written_off:0,billed:0});
  expect(report.totals).to.include({hours:3,work_value:300,written_off:200,billed:0});
  const all=await s.db('customers').where({account_id:1}).pluck('customer_id');
  const performance=await service.getBillingPerformance(s.db,1,{year:Number(year),excludeIds:all.filter(i=>i!==billed.id)});
  expect(report.totals.work_value).to.equal(performance.totals.work_entered_value);
  expect(report.totals.billed).to.equal(performance.totals.net_billed);
  expect(report.totals.hours).to.equal(performance.totals.work_entered_hours);
 });
 it('exports the same figures as CSV and PDF',async()=>{
  const csv=await get(url.replace('?','/export?format=csv&'));
  expect(csv.status).to.equal(200);expect(csv.headers['content-disposition']).to.include(`client_work_${year}-01-01_${year}-12-31.csv`);
  expect(csv.text).to.include('LTDFH client work oracle').and.to.include('Client work no activity');
  const pdf=await get(url.replace('?','/export?format=pdf&')).buffer(true).parse((res,done)=>{const c=[];res.on('data',d=>c.push(d));res.on('end',()=>done(null,Buffer.concat(c)));});
  expect(pdf.status).to.equal(200);expect(s.pdf(pdf.body)).to.include('Client Work Report').and.to.include('LTDFH client work oracle');
 });
 it('refuses no login, an unknown client and an empty selection',async()=>{
  expect((await s.request.get(url)).status).to.equal(401);
  expect((await get(url.replace(`customers=${billed.id},${idle.id}`,'customers=2147483646'))).status).to.equal(404);
  expect((await get(url.replace(`customers=${billed.id},${idle.id}`,'customers='))).status).to.equal(400);
 });
});
