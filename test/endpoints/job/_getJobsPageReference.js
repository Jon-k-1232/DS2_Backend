'use strict';
// FROZEN REFERENCE. Not a test and not used by the application.
// jobService.getJobsPage exactly as it was at commit a794ba1, before the count was folded into the page query: one
// query for the total, then a second for the page. Kept verbatim (only the require paths and the function name differ)
// so the specs can prove the current implementation returns the same value. Do not "fix" or modernize this file.
const getJobsPageBefore = async (db, accountID, {limit=20,offset=0,searchTerm='',customerId,sort='customer_job_id',direction='desc',latest=false,jobTypeId,categoryId,currentCycle=false}={}) => {
      const allowed={customer_job_id:'j.customer_job_id',customer_name:'c.display_name',job_description:'t.job_description',created_at:'j.created_at',current_job_total:'j.current_job_total',is_job_complete:'j.is_job_complete'};
      if(!Object.hasOwn(allowed,sort))throw require('../../../src/endpoints/payments/ledger-helpers').ruleError('Invalid job sort column.',400);
      const scope=require('../../../src/utils/auditContext').storage.getStore();
      const entityId=scope?.billingScope ? scope.billingEntityId : null;
      let source=db('public.customer_jobs').where('account_id',Number(accountID));
      if(entityId)source.where(b=>b.whereNull('billing_entity_id').orWhere('billing_entity_id',Number(entityId)));
      if(customerId)source.where('customer_id',Number(customerId));
      if(latest && !currentCycle)source=source.select('*',db.raw('row_number() over(partition by coalesce(parent_job_id,customer_job_id) order by created_at desc,customer_job_id desc) as family_rank'));
      else source=source.select('*');
      const base=db.from(source.as('j'))
         .join('customer_job_types as t',function(){this.on('t.job_type_id','j.job_type_id').andOn('t.account_id','j.account_id');})
         .join('customer_job_categories as cat',function(){this.on('cat.customer_job_category_id','t.customer_job_category_id').andOn('cat.account_id','j.account_id');})
         .join('customers as c',function(){this.on('c.customer_id','j.customer_id').andOn('c.account_id','j.account_id');});
      if(latest && !currentCycle)base.where('j.family_rank',1);
      if(currentCycle){
         const amounts=db('public.customer_transactions as work').where({'work.account_id':Number(accountID),'work.customer_id':Number(customerId)})
            .select('work.customer_job_id').sum({total_transaction:db.raw('CASE WHEN work.is_transaction_billable AND work.retainer_id IS NULL AND work.customer_invoice_id IS NULL THEN work.total_transaction ELSE 0 END')})
            .groupBy('work.customer_job_id');
         if(entityId){
            for(const [table,alias] of [['legacy_billing_scopes','bs'],['legacy_financial_entity_attributions','at'],['billing_entity_reviews','review']])
               amounts.leftJoin(`public.${table} as ${alias}`,function(){this.on(`${alias}.account_id`,'work.account_id').andOn(`${alias}.record_id`,'work.transaction_id').andOn(db.raw('?? = ?',[`${alias}.table_name`,'customer_transactions']));});
            amounts.leftJoin('public.billing_entity_resolutions as resolution',function(){this.on('resolution.account_id','review.account_id').andOn('resolution.review_id','review.review_id');})
               .whereRaw('COALESCE(work.billing_entity_id,bs.billing_entity_id,at.billing_entity_id,resolution.billing_entity_id) = ?',[Number(entityId)]);
         }
         base.join(amounts.as('cycle'),'cycle.customer_job_id','j.customer_job_id');
      }
      if(jobTypeId)base.where('j.job_type_id',jobTypeId);
      if(categoryId)base.where('t.customer_job_category_id',categoryId);
      if(searchTerm)base.where(b=>b.whereILike('t.job_description',`%${searchTerm}%`).orWhereILike('cat.customer_job_category',`%${searchTerm}%`).orWhereILike('c.display_name',`%${searchTerm}%`).orWhereILike('j.notes',`%${searchTerm}%`).orWhereRaw('j.customer_job_id::text = ?',[searchTerm]));
      const count=await base.clone().count('* as count').first();
      const page=base.select('j.*','t.job_description','t.book_rate','t.customer_job_category_id','cat.customer_job_category','c.display_name as customer_name')
         .orderBy(allowed[sort],direction).orderBy('j.customer_job_id',direction).limit(limit).offset(offset);
      if(currentCycle)page.select('cycle.total_transaction');
      if(scope?.billingScope)page.select(db.raw('public.ds2_effective_entity(j.account_id, ?, j.customer_job_id, j.billing_entity_id) AS effective_billing_entity_id',['customer_jobs']));
      const jobs=await page;
      return {jobs:jobs.map(({effective_billing_entity_id,...j})=>({...j,...(scope?.billingScope?{billing_entity_id:effective_billing_entity_id}:{}),display_name:`${j.job_description} - ${j.customer_job_category}`})),totalCount:Number(count.count)};
};

module.exports = { getJobsPageBefore };
