'use strict';
// Audit A2 fixture: every A2 reproduction runs against the synthetic tenant 9001, never the clean-room tenant 1.
// The scenario database is rebuilt by Scenario.boot(); this subclass then seeds tenant 9001 in it (account, default business,
// one admin and one staff user, a job type, a work description) and re-points the account-1 helpers of _scenario.js at it.
// _scenario.js and the prescribed boot/reset are unchanged. Tokens, URLs, SQL filters and audit actors all use 9001.
const {randomUUID}=require('crypto');
const jwt=require('jsonwebtoken');
const {PathScenario,expect,ok}=require('./_path-matrix');
const {today,money}=require('./_scenario');
const {fixtureMaintenance}=require('./_sent-fixture');

const ACCOUNT=9001,ADMIN=90013,STAFF=90011,CATEGORY=90001,JOB_TYPE=900201,WORK_DESCRIPTION=90031;
const BASE=`${ACCOUNT}/${ADMIN}`;
const ACTORS={a2:[ADMIN,'a2-admin@scenario.test'],a2staff:[STAFF,'a2-staff@scenario.test']};

class A2Scenario extends PathScenario {
   async boot() {
      await super.boot();
      await this.seedTenant();
      this.entity=(await this.db('billing_entities').where({account_id:ACCOUNT,is_default:true}).first()).billing_entity_id;
      expect(this.entity,'tenant 9001 has a default business').to.be.a('number');
      return this;
   }
   async seedTenant() {
      const db=this.db;
      await db('accounts').insert({account_id:ACCOUNT,account_name:'A2 Fixture Account',account_type:'business',is_account_active:true,
         account_statement:'Please reference invoice number on payment.',account_interest_statement:'Balances unpaid for 30 days accrue interest at the rate of 18% per annum.',
         account_invoice_interest_rate:1.5,account_invoice_template_option:'template_one',storage_slug:'A2_Fixture_Account'});
      await db('account_information').insert({account_id:ACCOUNT,account_street:'100 Ledger Way',account_city:'Phoenix',account_state:'AZ',account_zip:'85001',
         account_email:'billing@a2.test',account_phone:'602-555-0100',is_this_address_active:true,is_account_physical_address:true,is_account_billing_address:true,is_account_mailing_address:true});
      await db('users').insert([
         {user_id:ADMIN,account_id:ACCOUNT,email:ACTORS.a2[1],display_name:'A2 Admin',cost_rate:0,billing_rate:0,job_title:'Partner',access_level:'Super Admin',is_user_active:true},
         {user_id:STAFF,account_id:ACCOUNT,email:ACTORS.a2staff[1],display_name:'A2 Staff',cost_rate:40,billing_rate:100,job_title:'Accountant',access_level:'User',is_user_active:true}]);
      await db('customer_job_categories').insert({customer_job_category_id:CATEGORY,account_id:ACCOUNT,customer_job_category:'A2 Services',is_job_category_active:true,created_by_user_id:ADMIN});
      await db('customer_job_types').insert({job_type_id:JOB_TYPE,account_id:ACCOUNT,customer_job_category_id:CATEGORY,job_description:'A2 Engagement',book_rate:100,estimated_straight_time:60,is_job_type_active:true,created_by_user_id:ADMIN});
      await db('customer_general_work_descriptions').insert({general_work_description_id:WORK_DESCRIPTION,account_id:ACCOUNT,general_work_description:'A2 Work',estimated_time:60,is_general_work_description_active:true,created_by_user_id:ADMIN});
      // Letterhead fields of the default business (fixture-only maintenance, never reachable from the application).
      await fixtureMaintenance(db,ACCOUNT,trx=>trx('billing_entities').where({account_id:ACCOUNT,is_default:true})
         .update({address_line1:'100 Ledger Way',city:'Phoenix',state:'AZ',postal_code:'85001',email:'billing@a2.test',phone:'602-555-0100'}));
   }
   // ---- authentication and requests (tenant 9001 only) ----
   token(role='a2',extra={}) {
      const actor=ACTORS[role];
      if(!actor)throw new Error(`A2 specs authenticate as tenant 9001 only, not "${role}"`);
      return jwt.sign({user_id:actor[0]},process.env.JWT_SECRET,{subject:actor[1],expiresIn:'2h',algorithm:'HS256',...extra});
   }
   req(method,url,body,role='a2') {
      let r=this.request[method](url).set('Authorization',`Bearer ${this.token(role)}`);
      return require('./_audit-request')(body===undefined?r:r.send(body),this.db,ACTORS[role][0]);
   }
   // Raw request with an Idempotency-Key, for the receipt, credit and correction routes.
   idem(method,url,body,key=randomUUID()) {
      const r=this.request[method](url).set('Authorization',`Bearer ${this.token()}`).set('Idempotency-Key',key);
      return body===undefined?r:r.send(body);
   }
   get base() { return BASE; }
   get account() { return ACCOUNT; }
   get admin() { return ADMIN; }
   // ---- clients, work, statements ----
   customerBody(name,more={}) { return {...super.customerBody(name,more),accountID:ACCOUNT,userID:ADMIN}; }
   async customer(name,more={}) {
      const payload=this.customerBody(name,more);
      ok(await this.post(`/customer/createCustomer/${BASE}`,{customer:payload}));
      const c=await this.db('customers').where({account_id:ACCOUNT,display_name:name}).first();
      expect(c,name).to.exist;
      const info=await this.db('customer_information').where({account_id:ACCOUNT,customer_id:c.customer_id}).first();
      c.id=c.customer_id;c.info=info;c.payload={...payload,customerID:c.id,customerInfoID:info.customer_info_id};c.name=name;c.jobs={};
      await this.check(c,{n:0,b:0,r:0});
      return c;
   }
   jobBody(c,type=JOB_TYPE,more={}) { return {...super.jobBody(c,type,more),accountID:ACCOUNT,userID:ADMIN}; }
   // One job per client and business; created with the business explicitly selected.
   async job(c,entityId=this.entity) {
      c.jobs=c.jobs||{};
      if(!c.jobs[entityId]){
         ok(await this.post(`/jobs/createJob/${BASE}`,{entityId,job:this.jobBody(c)}));
         c.jobs[entityId]=await this.db('customer_jobs').where({account_id:ACCOUNT,customer_id:c.id,job_type_id:JOB_TYPE}).whereNull('parent_job_id').orderBy('customer_job_id','desc').first();
      }
      return c.jobs[entityId];
   }
   transaction(c,job,amount,more={}) { return {...super.transaction(c,job,amount,more),accountID:ACCOUNT,loggedByUserID:ADMIN,loggedForUserID:STAFF,selectedGeneralWorkDescriptionID:WORK_DESCRIPTION}; }
   async work(c,job,amount,more={}) {
      const payload=this.transaction(c,job,amount,more);
      const before=await this.db('customer_transactions').where({account_id:ACCOUNT,customer_id:c.id}).max({id:'transaction_id'}).first();
      ok(await this.post(`/transactions/createTransaction/${BASE}`,{transaction:payload}));
      const rows=await this.db('customer_transactions').where('transaction_id','>',before.id||0).where({account_id:ACCOUNT,customer_id:c.id});
      expect(rows).to.have.lengthOf(1);
      expect(money(rows[0].total_transaction)).to.equal(amount);
      return rows[0];
   }
   async preview(c,flags={}) { return ok(await this.post(`/invoices/createInvoice/${BASE}`,this.configuration([c],{},flags))).invoicesWithDetail[0]; }
   async finalize(customers,settings={},flags={}) { return ok(await this.post(`/invoices/createInvoice/${BASE}`,this.configuration(customers,{isFinalized:true,isCsvOnly:true,...settings},flags))); }
   // Work of `amount` finalized into a new statement in the given business; returns that statement's parent row.
   async invoice(c,amount,entityId=this.entity) {
      await this.work(c,await this.job(c,entityId),amount,{entityId});
      await this.finalize([c],{entityId,allowSameDayRebill:true});
      return this.db('customer_invoices').where({account_id:ACCOUNT,customer_id:c.id}).whereNull('parent_invoice_id').orderBy('customer_invoice_id','desc').first();
   }
   async audit(c) {
      const job=ok(await this.post(`/accountAudit/run/${BASE}`,{customer_ids:[c.id],notes:'a2 oracle'}));
      let result;
      for(let attempt=0;attempt<1000;attempt++){
         result=ok(await this.get(`/accountAudit/job/${job.job_id}/${BASE}`));
         if(result.processing_status!=='processing')break;
         await new Promise(resolve=>setTimeout(resolve,10));
      }
      expect(result.processing_status,JSON.stringify(result)).to.equal('complete');
      expect(result.results).to.have.lengthOf(1);
      expect(result.results[0].status,JSON.stringify(result)).to.equal('completed');
      return ok(await this.get(`/accountAudit/audit/${result.results[0].audit_id}/${BASE}`)).audit;
   }
   // Engine, saved audit and live AR agree for the client (same oracle as Scenario.check, tenant 9001).
   async check(c,e) {
      const body=ok(await this.post(`/invoices/createInvoice/${BASE}`,this.configuration([c])));
      const p=body.invoicesWithDetail[0];
      if(!p){
         expect((body.skippedCustomers||[]).map(x=>x.code),`${c.name} skipped as internal`).to.deep.equal(['INTERNAL_CLIENT']);
         expect(e.n,`${c.name} next bill`).to.equal(0);
      }else{
         expect(money(p.invoiceTotal),`${c.name} next bill`).to.equal(e.n);
         expect(money(p.outstandingInvoices.outstandingInvoiceTotal),`${c.name} billed`).to.equal(e.b);
         expect(money(p.retainers.retainerTotal),`${c.name} retainer`).to.equal(e.r||0);
      }
      const a=await this.audit(c);
      expect(money(a.audit_balance),`${c.name} saved audit`).to.equal(e.n);
      expect(money(a.outstanding_invoices),`${c.name} audit billed`).to.equal(e.b);
      expect(money(a.balance_difference),`${c.name} audit difference`).to.equal(0);
      expect(a.discrepancies.filter(d=>d.severity!=='info'),`${c.name} audit findings`).to.deep.equal([]);
      const ar=await this.aging(c);
      expect(ar?money(ar.total_outstanding):0,`${c.name} AR`).to.equal(e.b);
      return {preview:p,audit:a,ar};
   }
   // ---- reads ----
   async aging(c,query='') {
      const rows=ok(await this.get(`/accountsReceivable/aging/${BASE}?limit=500${query}`)).arAging.customers;
      return rows.find(r=>r.customer_id===c.id);
   }
   async openState(c,entityId=this.entity) { return ok(await this.get(`/payments/open-obligations?customerId=${c.id}&entityId=${entityId}`)); }
   // Receive payment through the receipt route. Allocations default to oldest-first for `applied` (default: all of `amount`).
   async receive(c,amount,{applied=amount,allocations,reference=randomUUID(),entityId=this.entity,date=today(),reason,raw=false}={}) {
      const st=await this.openState(c,entityId);
      let left=Math.round(applied*100);
      const lines=allocations||st.obligations.flatMap(o=>{const n=Math.min(left,o.openCents);left-=n;return n?[{obligationId:o.obligation_id,amount:n/100}]:[];});
      const res=await this.idem('post','/payments/receipts',{customerId:c.id,entityId,amount,date,method:'check',reference,...(reason?{reason}:{}),ledgerFingerprint:st.ledgerFingerprint,allocations:lines});
      return raw?res:ok(res);
   }
   // A second business for the tenant (the default one cannot be deactivated).
   async business(prefix) {
      const res=await this.idem('post','/billing-entities',{name:`A2 Business ${prefix}`,legal_name:`A2 Business ${prefix} LLC`,invoice_prefix:prefix,address_line1:'20 Scenario Lane',city:'Phoenix',state:'AZ',postal_code:'85001',phone:'602-555-0100',email:'a2@example.test',reason:'A2 fixture business'});
      return ok(res).entity.billing_entity_id;
   }
   async binary(url) {
      const r=await this.request.get(url).set('Authorization',`Bearer ${this.token()}`).buffer(true).parse((res,cb)=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>cb(null,Buffer.concat(chunks)));});
      expect(r.status,`GET ${url}`).to.equal(200);
      return r.body;
   }
}
module.exports={A2Scenario,ACCOUNT,ADMIN,STAFF,BASE,expect,ok};
