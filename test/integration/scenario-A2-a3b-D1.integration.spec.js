'use strict';
const {A2Scenario,expect}=require('./_a2-account');
const {fixtureMaintenance}=require('./_sent-fixture');
const {money}=require('./_scenario');
const invoiceService=require('../../src/endpoints/invoice/invoice-service');
// Audit A2 a3b-D1 (tenant 9001), both cases of the finding, in one test so a failure shows both observations.
// Case A. A legacy statement absorbed before the cutover was zeroed IN PLACE by zeroOutAbsorbedInvoices (invoice-service.js): the old
//   row keeps no earlier snapshot, only remaining=0 and an "[absorbed_by:INV-2@date]" marker. AR as of a date before the carrying
//   statement must still show that debt, but historicalBalance (legacy-obligations.js) drops the marked row.
// Case B. A locked (sent) legacy parent stays at $500: payment-logic.js applyParentMirror returns early for a sent invoice, so the
//   $200 payment dated 01-10 but recorded 01-15 exists only as a child snapshot recorded 01-15. historicalBalance excludes a child
//   snapshot whose recording date is after the as-of date (legacy-obligations.js:40), so AR as of 01-12 with a recorded cutoff after
//   01-15 still shows $500 although the payment was effective 01-10 and known at that cutoff. Expected: $300.
describe('A2 a3b-D1 historical AR of legacy statements',function(){
 this.timeout(180000);let s,e;
 const RECORDED_AFTER_PAYMENT='2026-01-16T00:00:00.000000Z',RECORDED_BEFORE_PAYMENT='2026-01-14T00:00:00.000000Z';
 const total=async(c,asOf,recordedThrough)=>{const row=await s.aging(c,`&asOf=${asOf}${recordedThrough?`&recordedThrough=${recordedThrough}`:''}`);return row?{total:money(row.total_outstanding),b0_30:money(row.bucket_0_30)}:null;};
 before(async()=>{s=await new A2Scenario().boot();e=s.entity;});
 after(async()=>{if(s)await s.close();});
 it('a3b-D1: AR keeps the absorbed $500.00 before the absorbing statement, and a backdated $200.00 payment lowers a locked legacy invoice from its effective date',async()=>{
  const base=c=>({account_id:s.account,customer_id:c.id,customer_info_id:c.info.customer_info_id,billing_entity_id:e,total_payments:0,total_write_offs:0,total_retainers:0,created_by_user_id:s.admin});

  // ---- Case A: INV-1 (2026-01-10, $500) was absorbed by INV-2 (2026-01-20, balance forward $500); the old row was zeroed in place.
  const a=await s.customer('A2 D1 absorbed legacy');
  await s.db.transaction(async trx=>{
   const [original]=await trx('customer_invoices').insert({...base(a),invoice_number:'A2-D1-1',invoice_date:'2026-01-10',due_date:'2026-01-26',beginning_balance:0,total_charges:500,total_amount_due:500,remaining_balance_on_invoice:500,is_invoice_paid_in_full:false,fully_paid_date:null,created_at:'2026-01-10 12:00:00'}).returning('*');
   const [carrier]=await trx('customer_invoices').insert({...base(a),invoice_number:'A2-D1-2',invoice_date:'2026-01-20',due_date:'2026-02-05',beginning_balance:500,total_charges:0,total_amount_due:500,remaining_balance_on_invoice:500,is_invoice_paid_in_full:false,created_at:'2026-01-20 12:00:00'}).returning('*');
   await invoiceService.zeroOutAbsorbedInvoices(trx,s.account,a.id,carrier,[original.customer_invoice_id]);
   const absorbed=await trx('customer_invoices').where({customer_invoice_id:original.customer_invoice_id}).first();
   expect(absorbed.notes).to.include('[absorbed_by:A2-D1-2@2026-01-20]');
   expect(money(absorbed.remaining_balance_on_invoice)).to.equal(0);
   expect(absorbed.is_invoice_paid_in_full).to.equal(false);
   expect(absorbed.fully_paid_date).to.equal(null);
   expect(absorbed.created_at).to.deep.equal(original.created_at);
  });
  // Preconditions: after the absorbing statement the client owes $500; the client is not converted.
  expect(await total(a,'2026-01-25'),'case A: AR as of 2026-01-25').to.deep.equal({total:500,b0_30:500});
  expect((await total(a,'2026-01-20')).total,'case A: AR as of 2026-01-20').to.equal(500);

  // ---- Case B: locked legacy parent, $500, recorded 2026-01-05; $200 payment effective 2026-01-10, recorded 2026-01-15.
  const b=await s.customer('A2 D1 backdated payment');
  const [parent,child,payment]=await fixtureMaintenance(s.db,s.account,async trx=>{
   const [p]=await trx('customer_invoices').insert({...base(b),invoice_number:'A2-D1B-1',invoice_date:'2026-01-05',due_date:'2026-01-21',beginning_balance:0,total_charges:500,total_amount_due:500,remaining_balance_on_invoice:500,is_invoice_paid_in_full:false,invoice_file_location:'local-fixture/a2-d1b.pdf',created_at:'2026-01-05 12:00:00'}).returning('*');
   // The snapshot the payment created; the parent mirror was skipped because the parent is locked.
   const [ch]=await trx('customer_invoices').insert({...base(b),invoice_number:'A2-D1B-1',parent_invoice_id:p.customer_invoice_id,invoice_date:'2026-01-05',due_date:'2026-01-21',beginning_balance:0,total_charges:500,total_payments:-200,total_amount_due:500,remaining_balance_on_invoice:300,is_invoice_paid_in_full:false,created_at:'2026-01-15 12:00:00'}).returning('*');
   const [pay]=await trx('customer_payments').insert({account_id:s.account,customer_id:b.id,billing_entity_id:e,created_by_user_id:s.admin,customer_invoice_id:ch.customer_invoice_id,payment_date:'2026-01-10',payment_amount:-200,form_of_payment:'Check',payment_reference_number:'A2-D1B-P',is_transaction_billable:true,created_at:'2026-01-15 12:00:00'}).returning('*');
   return [p,ch,pay];
  });
  // Preconditions: the payment's effective date is 01-10 and it was recorded 01-15; the parent is sent-locked, still $500, and underived.
  expect((await s.db('customer_payments').where({payment_id:payment.payment_id}).select(s.db.raw("to_char(payment_date,'YYYY-MM-DD') AS effective, to_char(created_at,'YYYY-MM-DD') AS recorded")).first()),'payment dates').to.deep.equal({effective:'2026-01-10',recorded:'2026-01-15'});
  expect(money(payment.payment_amount),'payment amount').to.equal(-200);
  expect((await s.db.raw("SELECT ds2_locked_invoice('customer_invoices',?,?) AS number",[parent.customer_invoice_id,s.account])).rows[0].number,'the legacy parent is sent-locked').to.equal('A2-D1B-1');
  expect(money((await s.db('customer_invoices').where({customer_invoice_id:parent.customer_invoice_id}).first()).remaining_balance_on_invoice),'locked parent still shows $500').to.equal(500);
  expect(money(child.remaining_balance_on_invoice),'the child snapshot after the payment').to.equal(300);
  expect(await s.db('ar_derivations').where({customer_id:b.id}),'case B: the client is not converted').to.have.length(0);
  // Knowledge boundary: before the 01-15 recording the debt was $500 as of 01-12; after 01-15 the current-day view is $300.
  expect(await total(b,'2026-01-12',RECORDED_BEFORE_PAYMENT),'case B: as of 01-12 known through 01-14').to.deep.equal({total:500,b0_30:500});
  expect((await total(b,'2026-01-20',RECORDED_AFTER_PAYMENT)).total,'case B: as of 01-20 known through 01-16').to.equal(300);

  // ---- The defect observations. Expected: A keeps $500 aged 5 days; B is $300 as of 01-12 once the payment is known.
  const observed={
   caseA:await total(a,'2026-01-15','2026-01-26T00:00:00Z'),
   caseB:await total(b,'2026-01-12',RECORDED_AFTER_PAYMENT)
  };
  expect(observed).to.deep.equal({caseA:{total:500,b0_30:500},caseB:{total:300,b0_30:300}});
 });
});
