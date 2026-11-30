const { _stringFallbackRedact } = require('../utils/comprehend');

const FEW_SHOT_LIMIT = Number(process.env.FEW_SHOT_LIMIT || 5);

async function loadReferenceData(db, accountId) {
   const [categories, jobTypes, gwds] = await Promise.all([
      db('customer_job_categories').where({ account_id: accountId, is_job_category_active: true }).select('customer_job_category_id', 'customer_job_category'),
      db('customer_job_types').where({ account_id: accountId, is_job_type_active: true }).select('job_type_id', 'customer_job_category_id', 'job_description'),
      db('customer_general_work_descriptions').where({ account_id: accountId, is_general_work_description_active: true }).select('general_work_description_id', 'general_work_description')
   ]);
   return {
      general_work_descriptions: gwds.map(g => ({ id: g.general_work_description_id, label: g.general_work_description })),
      job_categories: categories.map(c => ({ id: c.customer_job_category_id, label: c.customer_job_category })),
      job_types: jobTypes.map(j => ({ id: j.job_type_id, label: j.job_description, category_id: j.customer_job_category_id }))
   };
}

async function loadFewShots(db, accountId, knownNames, ordinaryWords) {
   // Combine the legacy ai_category_training_examples (work-desc-only) with the
   // newer ai_reviewer_corrections (any field). Both must have sanitized_notes
   // to be useful as a few-shot prompt.
   const [legacy, reviewerEdits] = await Promise.all([
      db('ai_category_training_examples')
         .where({ account_id: accountId })
         .whereNotNull('final_category')
         .whereNotNull('sanitized_notes')
         .orderBy('updated_at', 'desc')
         .limit(FEW_SHOT_LIMIT)
         .select('sanitized_notes', 'duration_minutes', 'final_category as final_label', 'updated_at as ts'),
      db('ai_reviewer_corrections')
         .where({ account_id: accountId, field_name: 'general_work_description_id' })
         .whereNotNull('sanitized_notes')
         .whereNotNull('final_label')
         .orderBy('created_at', 'desc')
         .limit(FEW_SHOT_LIMIT)
         .select('sanitized_notes', db.raw('NULL as duration_minutes'), 'final_label', 'created_at as ts')
   ]);

   // Merge, dedupe by (sanitized_notes, final_label), keep most recent first
   const merged = [...reviewerEdits, ...legacy]
      .sort((a, b) => new Date(b.ts) - new Date(a.ts));
   const seen = new Set();
   const out = [];
   for (const r of merged) {
      const key = `${r.sanitized_notes}|${r.final_label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
         sanitized_notes: _stringFallbackRedact(r.sanitized_notes, knownNames, undefined, ordinaryWords),
         duration_minutes: r.duration_minutes,
         final_general_work_description: r.final_label
      });
      if (out.length >= FEW_SHOT_LIMIT) break;
   }
   return out;
}

module.exports = { loadReferenceData, loadFewShots };
