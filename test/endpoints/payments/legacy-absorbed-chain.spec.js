const {historicalBalance}=require('../../../src/endpoints/payments/legacy-obligations');
// a3b-D1: a chain zeroed in place by absorption is rebuilt from dated evidence, so a write-off lowers it only from the cutoff that sees it.
describe('Legacy absorbed chain with a dated write-off',()=>{
 const marker='[absorbed_by:INV-2@2026-01-20]';
 const root={customer_invoice_id:1,parent_invoice_id:null,invoice_number:'INV-1',invoice_date:'2026-01-10',created_at_exact:'2026-01-10 12:00:00',beginning_balance:'0.00',total_amount_due:'500.00',remaining_balance_on_invoice:'0.00',notes:marker};
 const snapshot={...root,customer_invoice_id:2,parent_invoice_id:1,created_at_exact:'2026-01-12 12:00:00'};
 const carrier={customer_invoice_id:3,parent_invoice_id:null,invoice_number:'INV-2',invoice_date:'2026-01-20',created_at_exact:'2026-01-20 12:00:00',beginning_balance:'450.00',total_amount_due:'450.00',remaining_balance_on_invoice:'450.00',notes:null};
 const writeOffs=[{writeoff_id:1,customer_invoice_id:2,writeoff_date:'2026-01-12',writeoff_amount:'-50.00',created_at_exact:'2026-01-12 12:00:00'}];
 const at=(asOf,recordedThrough)=>historicalBalance([root,snapshot,carrier],{asOf,recordedThrough,writeOffs});
 it('shows the full $500.00 at a cutoff recorded before the write-off',()=>expect(at('2026-01-15','2026-01-11T00:00:00Z')).eq(50000));
 it('shows $450.00 at a cutoff recorded after the write-off',()=>expect(at('2026-01-15','2026-01-13T00:00:00Z')).eq(45000));
 it('shows the full $500.00 on a date before the write-off took effect, even when it is recorded by the cutoff',()=>expect(at('2026-01-11','2026-01-30T00:00:00Z')).eq(50000));
 it('shows the carrier balance once the absorbing statement is effective and recorded',()=>expect(at('2026-01-25','2026-01-30T00:00:00Z')).eq(45000));
});
