const { measure } = require('../../scripts/ai-eval/name-guard-false-blocks');

describe('static name-guard measurement', () => {
   it('measures the rendered instructions, labels and redacted examples in a read-only transaction', async () => {
      const tables = {
         customers: [],
         users: [{ display_name: 'Katherine Frostmere' }, { display_name: 'Alderwick Admin' }, { display_name: 'Elara Fields' }, { display_name: 'Timesheet' }],
         customer_transactions: ['Called Katherine and katherine', 'Met Katherine', 'katherine and frostmere', 'ADMIN/BACK-OFFICE WORK',
            'Ref 123-45-6789', 'Sent to clerks@example.test'].map(detailed_work_description => ({ detailed_work_description })),
         customer_general_work_descriptions: [{ general_work_description_id: 15, general_work_description: 'Katherine reports' }],
         customer_job_categories: [{ customer_job_category_id: 8, customer_job_category: 'Reconciliation' }],
         customer_job_types: [{ job_type_id: 9, job_description: 'Frostmere records' }],
         ai_category_training_examples: [
            { sanitized_notes: 'Emailed Katherine', final_label: 'Payroll' },
            { sanitized_notes: 'Prepared reports', final_label: 'Katherine reports' }
         ],
         ai_reviewer_corrections: []
      };
      let readOnly = false;
      const trx = table => {
         expect(readOnly).to.equal(true);
         const q = {
            where(scope) { expect(scope.account_id).to.equal(1); return q; },
            whereRaw(sql) { expect(sql).to.equal("detailed_work_description ~ '[^[:space:]]'"); return q; },
            whereNotNull: () => q, orderBy: () => q,
            limit(n) { if (table === 'customer_transactions') expect(n).to.equal(4000); return q; },
            select: () => tables[table]
         };
         return q;
      };
      trx.raw = sql => {
         if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') readOnly = true;
         else expect(sql).to.equal('NULL as duration_minutes');
      };
      expect(await measure({ transaction: fn => fn(trx) })).to.deep.equal({
         instructions: { checked: 4, blocked: 0, informationalRawBlocked: 1, informationalCaseInsensitiveBlocked: 3 },
         labels: {
            general_work_descriptions: { checked: 1, blocked: 1 },
            job_categories: { checked: 1, blocked: 0 },
            job_types: { checked: 1, blocked: 1 }
         },
         fewShots: { checked: 2, blocked: 1 },
         notes: { checked: 6, changed: 4, withLowercaseSpan: 0 }
      });
   });
});
