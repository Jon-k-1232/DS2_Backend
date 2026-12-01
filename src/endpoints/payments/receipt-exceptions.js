'use strict';

async function unresolvedReceiptIds(db,accountId,receiptIds,recordedThrough,asOf){
 const ids=[...new Set(receiptIds)].filter(id=>id!=null);
 const flagged=new Set();
 if(!ids.length)return flagged;
 // Transferred lots keep the origin receipt, which can belong to another entity.
 const query=db('public.receipt_events').where({account_id:accountId}).whereIn('receipt_id',ids).select('receipt_id','kind');
 // Use the known receipt status even when pricing a backdated statement.
 if(recordedThrough)query.where('created_at','<=',recordedThrough);
 // A historical report also needs the flag (or its resolution) to have been in effect on its date: a check flagged after the
 // report date still held spendable credit on that date.
 if(asOf)query.where('effective_date','<=',asOf);
 const resolved=new Set();
 for(const {receipt_id,kind} of await query){
  if(kind==='exception_flagged')flagged.add(receipt_id);
  if(kind.startsWith('resolved_'))resolved.add(receipt_id);
 }
 for(const id of resolved)flagged.delete(id);
 return flagged;
}

function availableHeldCents(lots){
 return lots.reduce((n,lot)=>lot.kind==='held_receipt' && !lot.receiptBlocked?n+lot.availableCents:n,0);
}
module.exports={unresolvedReceiptIds,availableHeldCents};
