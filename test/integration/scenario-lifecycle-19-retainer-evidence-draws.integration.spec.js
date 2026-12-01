'use strict';
const {Scenario,ok,expect,money,today}=require('./_scenario');
const dayjs=require('dayjs');
const {randomUUID}=require('crypto');

// D2: an UNBILLED retainer-funded entry whose retainer chain gained a refund /
// adjustment event (or a transfer) after the draw used to fail with HTTP 500
// (P0409): editing or deleting it shifted every later snapshot in place,
// including the frozen evidence. It must append a compensating snapshot instead.
describe('retainer-funded work edited or deleted after a retainer event',function(){
 this.timeout(180000); const s=new Scenario(); let c,job,r,t;
 const eventUrl=x=>`/retainers/${x.retainer_id}/events/1/777`;
 const body=(kind,amount,more={})=>({kind,amount,date:today(),reason:'Owner correction',method:'Check',reference:'RETURN-01',...more});
 const rows=cust=>s.db('customer_retainers_and_prepayments').where({account_id:1,customer_id:cust.id}).orderBy('retainer_id');
 const balances=async cust=>(await rows(cust)).map(x=>money(x.current_amount));
 const payments=cust=>s.db('customer_payments').where({account_id:1,customer_id:cust.id}).orderBy('payment_id');
 // $500 retainer, one unbilled $100 funded entry (draw snapshot S1 = -400), then an event.
 async function fixture(name,kind,amount,more){
  const cust=await s.customer(name);const j=await s.job(cust);const hold=await s.retainer(cust,500);
  const work=await s.work(cust,j,100,{selectedRetainerID:hold.retainer_id});
  ok(await s.post(eventUrl(hold),body(kind,amount,more)));
  return {cust,j,hold,work};
 }
 before(async()=>{await s.boot();}); after(()=>s.close());

 it('refund $50 after the $100 draw: editing the unbilled entry to $120 leaves $330, appends one snapshot, keeps the event rows',async()=>{
  ({cust:c,j:job,hold:r,work:t}=await fixture('Evidence edit refund','refund',50));
  await s.check(c,{n:0,b:0,r:-350,charges:100,payments:-100,unlinked:[1,100]});
  const before=await rows(c);const events=await s.db('retainer_events').where({root_retainer_id:r.retainer_id});
  expect(before.map(x=>money(x.current_amount))).to.deep.equal([-500,-400,-350]);
  ok(await s.editWork(t,{unitCost:120,totalTransaction:120}));
  const after=await rows(c);
  expect(after.slice(0,3),'draw, event snapshot and root are untouched').to.deep.equal(before);
  expect(after.map(x=>money(x.current_amount))).to.deep.equal([-500,-400,-350,-330]);
  expect(after[3].parent_retainer_id).to.equal(r.retainer_id);expect(after[3].is_retainer_active).to.equal(true);
  expect(await s.db('retainer_events').where({root_retainer_id:r.retainer_id}),'event evidence untouched').to.deep.equal(events);
  const paid=await payments(c);expect(paid).to.have.length(1);expect(money(paid[0].payment_amount)).to.equal(-120);
  expect(paid[0].note).to.include(`[retainer_draw:${before[1].retainer_id}]`);expect(paid[0].customer_invoice_id).to.equal(null);
  expect((await s.db('customer_transactions').where({transaction_id:t.transaction_id}).first()).retainer_id).to.equal(before[1].retainer_id);
  await s.family(job,120);
  // preview, saved audit and the retainer's own history all say $330 is left.
  await s.check(c,{n:0,b:0,r:-330,charges:120,payments:-120,unlinked:[1,120]});
  const audit=await s.audit(c);expect(audit.summary.retainers.retainer_drawn).to.equal(120);expect(audit.summary.retainers.breakdown[0].refunded_to_date).to.equal(50);
  expect(ok(await s.get(eventUrl(r))).available).to.equal(330);
 });
 it('a second edit and the delete keep working on the compensated entry: $120 → $90 leaves $360, delete leaves $450',async()=>{
  const before=await rows(c);
  ok(await s.editWork(t,{unitCost:90,totalTransaction:90}));
  expect(await balances(c)).to.deep.equal([-500,-400,-350,-330,-360]);
  expect((await rows(c)).slice(0,4)).to.deep.equal(before);
  expect((await payments(c)).map(p=>money(p.payment_amount))).to.deep.equal([-90]);
  await s.family(job,90);await s.check(c,{n:0,b:0,r:-360,charges:90,payments:-90,unlinked:[1,90]});
  ok(await s.deleteWork(t));
  expect(await balances(c)).to.deep.equal([-500,-400,-350,-330,-360,-450]);
  expect(await s.db('customer_transactions').where({transaction_id:t.transaction_id})).to.have.length(0);
  expect(await payments(c)).to.have.length(0);
  await s.family(job,0);await s.check(c,{n:0,b:0,r:-450});
  expect(ok(await s.get(eventUrl(r))).available).to.equal(450);expect((await s.audit(c)).summary.retainers.retainer_drawn).to.equal(0);
 });
 it('refund $50 after the draw: deleting the unbilled $100 entry leaves $450 and removes its payment',async()=>{
  const {cust,j,hold,work}=await fixture('Evidence delete refund','refund',50);
  const before=await rows(cust);const events=await s.db('retainer_events').where({root_retainer_id:hold.retainer_id});
  ok(await s.deleteWork(work));
  const after=await rows(cust);
  expect(after.slice(0,3)).to.deep.equal(before);expect(after.map(x=>money(x.current_amount))).to.deep.equal([-500,-400,-350,-450]);
  expect(await s.db('retainer_events').where({root_retainer_id:hold.retainer_id})).to.deep.equal(events);
  expect(await payments(cust)).to.have.length(0);
  await s.family(j,0);await s.check(cust,{n:0,b:0,r:-450});
 });
 it('upward adjustment +$50 after the draw: edit to $120 leaves $430, delete leaves $550',async()=>{
  const {cust,j,hold,work}=await fixture('Evidence adjustment','adjustment',50,{direction:'increase'});
  const before=await rows(cust);expect(before.map(x=>money(x.current_amount))).to.deep.equal([-500,-400,-450]);
  ok(await s.editWork(work,{unitCost:120,totalTransaction:120}));
  expect((await rows(cust)).slice(0,3)).to.deep.equal(before);expect(await balances(cust)).to.deep.equal([-500,-400,-450,-430]);
  await s.family(j,120);await s.check(cust,{n:0,b:0,r:-430,charges:120,payments:-120,unlinked:[1,120]});
  const audit=await s.audit(cust);const chain=audit.summary.retainers.breakdown[0];
  expect(chain.drawn_to_date).to.equal(120);expect(audit.summary.retainers.total_prepaid_lifetime).to.equal(550); // D8: the +$50 is prepaid too
  ok(await s.deleteWork(work));
  expect(await balances(cust)).to.deep.equal([-500,-400,-450,-430,-550]);
  await s.family(j,0);await s.check(cust,{n:0,b:0,r:-550});expect(ok(await s.get(eventUrl(hold))).available).to.equal(550);
 });
 it('refuses an increase beyond the remaining balance with a 4xx and no writes',async()=>{
  const {cust,work}=await fixture('Evidence over balance','refund',50);
  await s.reject(()=>s.editWork(work,{unitCost:451,totalTransaction:451}),/retainer balance/i,cust,{n:0,b:0,r:-350,charges:100,payments:-100,unlinked:[1,100]},422);
  ok(await s.editWork(work,{unitCost:450,totalTransaction:450})); // exactly the $350 that is left, plus its own $100
  await s.check(cust,{n:0,b:0,r:0,charges:450,payments:-450,unlinked:[1,450]});
  expect((await rows(cust)).pop().is_retainer_active).to.equal(false);
 });
 it('refuses edit and delete of a billed funded entry with a 4xx (never 500)',async()=>{
  const {cust,work}=await fixture('Evidence billed','refund',50);
  await s.finalize([cust]);
  for(const action of [()=>s.editWork(work,{unitCost:120,totalTransaction:120}),()=>s.deleteWork(work)]) {
   const before=await s.state();const res=await action();const status=Number(res.body.status||res.status);
   expect(status,JSON.stringify(res.body)).to.be.within(400,499);expect(res.body.message).to.be.a('string').and.not.equal('');
   expect(await s.state()).to.deep.equal(before);
  }
 });

 // D3b: refunds and adjustments cannot be dated in the future (billing day, Arizona).
 it('rejects a refund or adjustment dated after today with 400, accepts today',async()=>{
  const cust=await s.customer('Evidence future date');await s.job(cust);const hold=await s.retainer(cust,100);
  const tomorrow=dayjs(today()).add(1,'day').format('YYYY-MM-DD');
  for(const date of [tomorrow,'2999-01-01','9999-12-31']) {
   await s.reject(()=>s.post(eventUrl(hold),body('refund',10,{date})),/after today/i,cust,{n:0,b:0,r:-100},400);
   await s.reject(()=>s.post(eventUrl(hold),body('adjustment',10,{direction:'increase',date})),/after today/i,cust,{n:0,b:0,r:-100},400);
  }
  expect((ok(await s.post(eventUrl(hold),body('refund',10,{date:today()})))).available).to.equal(90);
 });
});

// The same compensation when the later snapshot is a business-to-business credit transfer.
describe('retainer-funded work edited or deleted after a credit transfer',function(){
 this.timeout(180000); let s,a,b,client,job,hold,work,transfer;
 const {PathScenario}=require('./_path-matrix');
 const auditSvc=require('../../src/endpoints/accountAudit/account-audit-service');
 const {auditCustomerLedger}=require('../../src/endpoints/accountAudit/account-audit-logic');
 const ctx=require('../../src/endpoints/billingEntities/entity-context');
 const req=(method,url,payload,role='sa',key)=>{let q=s.request[method](url);if(role)q=q.set('Authorization',`Bearer ${s.token(role)}`);if(key)q=q.set('Idempotency-Key',key);return payload===undefined?q:q.send(payload);};
 // The source chain only (the transfer's destination is a separate root in the other business).
 const rows=()=>s.db('customer_retainers_and_prepayments').where({account_id:1,customer_id:client.id}).where(q=>q.where('retainer_id',hold.retainer_id).orWhere('parent_retainer_id',hold.retainer_id)).orderBy('retainer_id');
 const balances=async()=>(await rows()).map(x=>money(x.current_amount));
 before(async()=>{
  s=await new PathScenario().boot();a=(await s.db('billing_entities').where({account_id:1,is_default:true}).first()).billing_entity_id;
  b=ok(await req('post','/billing-entities',{name:'Scenario Advisory',legal_name:'Scenario Advisory LLC',invoice_prefix:'ADV',address_line1:'20 Advisory Lane',city:'Phoenix',state:'AZ',postal_code:'85001',phone:'602-555-0100',email:'advisory@example.test',reason:'Separate advisory business'})).entity.billing_entity_id;
  client=await s.customer('Evidence transfer');job=await s.job(client);
  hold=await s.retainer(client,500,{entityId:a});work=await s.work(client,job,100,{entityId:a,selectedRetainerID:hold.retainer_id});
  const draw=(await rows()).pop();
  ({transfer}=ok(await req('post','/billing-entities/transfers',{customerId:client.id,sourceEntityId:a,destinationEntityId:b,retainerId:hold.retainer_id,expectedSnapshotId:draw.retainer_id,amount:'50.00',reason:'Owner requested advisory credit'},'admin',randomUUID())));
 });
 after(async()=>{if(s)await s.close();});
 it('transfer $50 after the $100 draw: edit to $120 leaves $330 and the transfer rows are untouched',async()=>{
  const before=await rows();const transfers=await s.db('billing_credit_transfers').where({account_id:1});
  expect(before.map(x=>money(x.current_amount))).to.deep.equal([-500,-400,-350]);expect(before[2].retainer_id).to.equal(transfer.source_snapshot_id);
  ok(await s.editWork(work,{unitCost:120,totalTransaction:120}));
  expect((await rows()).slice(0,3)).to.deep.equal(before);expect(await balances()).to.deep.equal([-500,-400,-350,-330]);
  expect(await s.db('billing_credit_transfers').where({account_id:1})).to.deep.equal(transfers);
  expect((await s.db('customer_payments').where({account_id:1,customer_id:client.id})).map(p=>money(p.payment_amount))).to.deep.equal([-120]);
  const customer=await auditSvc.getCustomer(s.db,1,client.id);
  const audit=await ctx.run(a,async()=>auditCustomerLedger({customer,invoices:[],payments:[],writeoffs:[],transactions:[],retainers:await auditSvc.getRetainers(s.db,1,client.id)}));
  expect(audit.totals.retainer_available).to.equal(330);expect(audit.totals.retainer_drawn).to.equal(120);expect(audit.totals.retainer_transferred_out).to.equal(50);
 });
 it('delete after the transfer leaves $450 and removes the payment',async()=>{
  const before=await rows();
  ok(await s.deleteWork(work));
  expect((await rows()).slice(0,4)).to.deep.equal(before);expect(await balances()).to.deep.equal([-500,-400,-350,-330,-450]);
  expect(await s.db('customer_payments').where({account_id:1,customer_id:client.id})).to.have.length(0);
  expect(await s.db('customer_transactions').where({transaction_id:work.transaction_id})).to.have.length(0);
 });
});
