'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const dayjs=require('dayjs');
// Audit A2 a3b-D4 (tenant 9001). obligation-aging.js sorts non-numeric values with String(x).localeCompare(String(y)).
// Part 1: last_payment_date comes from SQL as a JS Date, so it sorts by "Fri Mar 06 2026 ..." vs "Wed Mar 04 2026 ...",
//   i.e. by weekday name: Friday (2026-03-06) sorts before Wednesday (2026-03-04) when ascending, which is backwards.
// Part 2: when both values are null the comparator returns 0 immediately, skipping the client/business tie-break promised by
//   docs/invoicing/accounts-receivable.md:19 ("Stable client/business tie-breaks; null ages last").
// One finding, one it: the null-date part runs first (while nobody has a payment), then the dated part.
describe('A2 a3b-D4 AR sort by last payment date',function(){
 this.timeout(180000);let s;
 const payment=(c,date)=>s.db('customer_payments').insert({account_id:s.account,customer_id:c.id,billing_entity_id:s.entity,created_by_user_id:s.admin,payment_date:date,payment_amount:-10,form_of_payment:'Check',payment_reference_number:'A2-D4-'+date,is_transaction_billable:true,customer_invoice_id:null});
 const day=value=>value==null?null:dayjs(value).format('YYYY-MM-DD');
 const page=async (number,limit,direction='asc')=>ok(await s.get(
  `/accountsReceivable/aging/${s.base}?page=${number}&limit=${limit}&sort=last_payment_date&direction=${direction}`
 )).arAging.customers;
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3b-D4: sorting by last payment date is chronological, and clients with no payment date keep client-then-business order across pages',async()=>{
  // ---- Part 2 first: four (client, business) rows and no payment anywhere ----
  const second=await s.business('AXB');
  const a=await s.customer('A2 D4 null a'),b=await s.customer('A2 D4 null b'),n=await s.customer('A2 D4 null c');
  await s.invoice(a,100);await s.invoice(a,70,second);await s.invoice(b,100);await s.invoice(n,100);
  expect(a.id<b.id && b.id<n.id && s.entity<second,'precondition: ids ascend in creation order and the default business has the lowest id').to.equal(true);
  expect(await s.db('customer_payments').where({account_id:s.account}),'precondition: nobody has a payment, so every last_payment_date is null').to.have.length(0);
  const key=(client,entity)=>`${client.id}:${entity}`;
  const required=[key(a,s.entity),key(a,second),key(b,s.entity),key(n,s.entity)];
  const first=await page(1,2),next=await page(2,2),beyond=await page(3,2);

  // ---- Part 1: two clients with dated last payments; the lower client id has the LATER payment ----
  // so neither an id tie-break nor a weekday-name sort gives the right order.
  const late=await s.customer('A2 D4 paid Friday'),early=await s.customer('A2 D4 paid Wednesday');
  await s.invoice(late,100);await s.invoice(early,100);
  await payment(late,'2026-03-06');await payment(early,'2026-03-04');
  const datedPages=async direction=>{
   const first=await page(1,1,direction),next=await page(2,1,direction);
   return [first,next].map(rows=>rows.map(r=>[r.customer_id,day(r.last_payment_date)]));
  };
  const ascending=await datedPages('asc'),descending=await datedPages('desc');
  const wed=[[early.id,'2026-03-04']],fri=[[late.id,'2026-03-06']];
  expect([...first,...next].map(r=>r.last_payment_date??null)).to.deep.equal([null,null,null,null]);
  expect({
   nullPages:[first,next,beyond].map(rows=>rows.map(r=>r.entity_key)),ascending,descending
  }).to.deep.equal({
   nullPages:[required.slice(0,2),required.slice(2),[]],ascending:[wed,fri],descending:[fri,wed]
  });
 });
});
