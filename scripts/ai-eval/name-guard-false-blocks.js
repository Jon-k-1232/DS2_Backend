'use strict';

const { makeDb } = require('../_db');
const { loadAccountKnownNames } = require('../../src/utils/piiRedactor');
const { _stringFallbackRedact } = require('../../src/utils/comprehend');
const { findKnownNames } = require('../../src/utils/piiGuard');
const { loadReferenceData, loadFewShots } = require('../../src/ai_integrations/trackerPromptData');
const { _piiRefusal } = require('../../src/ai_integrations/bedrock');
const { SYSTEM_PROMPT, judgeSystem, judgeRetryBlock, emptyCategoryBlock, fewShotBlock,
   ordinaryWordsForRefs } = require('../../src/ai_integrations/trackerPrompts');

async function measure(db) {
   return db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const accountId = 1;
      const names = await loadAccountKnownNames(trx, accountId);
      // The judge can see a selected job type beyond the categorizer's prompt limit.
      const refs = await loadReferenceData(trx, accountId);
      const ordinaryWords = ordinaryWordsForRefs(refs);
      const examples = await loadFewShots(trx, accountId, names, ordinaryWords);
      const hits = text => findKnownNames(text, names, ordinaryWords).length > 0;
      const message = block => ({ messages: [{ role: 'user', content: [block] }] });
      const blocked = request => Boolean(_piiRefusal({ ...request, knownNames: names, ordinaryWords }));
      const instructions = [{ system: SYSTEM_PROMPT }, message(emptyCategoryBlock), { system: judgeSystem }, message(judgeRetryBlock)];
      const raw = [SYSTEM_PROMPT, emptyCategoryBlock.text, judgeSystem, judgeRetryBlock.text];
      const labels = {};
      for (const [kind, rows] of Object.entries(refs)) {
         labels[kind] = { checked: rows.length, blocked: rows.filter(row => hits(row.label)).length };
      }
      const rows = await trx('customer_transactions').where({ account_id: accountId })
         .whereRaw("detailed_work_description ~ '[^[:space:]]'")
         .orderBy('transaction_date', 'desc').orderBy('transaction_id', 'desc')
         .limit(4000).select('detailed_work_description');
      const notes = { checked: rows.length, changed: 0, withLowercaseSpan: 0 };
      for (const { detailed_work_description: original } of rows) {
         let lowercase = false;
         const redacted = _stringFallbackRedact(original, names, nameSpan => {
            if (/\p{Ll}/u.test(nameSpan) && nameSpan === nameSpan.toLowerCase()) lowercase = true;
         }, ordinaryWords);
         if (redacted !== original) notes.changed++;
         if (lowercase) notes.withLowercaseSpan++;
      }
      return {
         instructions: { checked: instructions.length, blocked: instructions.filter(blocked).length,
            informationalRawBlocked: raw.filter(hits).length,
            informationalCaseInsensitiveBlocked: raw.filter(text => findKnownNames(text, names, new Set()).length).length },
         labels,
         fewShots: { checked: examples.length, blocked: examples.filter(ex => blocked(message(fewShotBlock(ex)))).length },
         notes
      };
   });
}

async function main() {
   const database = process.env.DATABASE_NAME;
   if (!database) throw new Error('DATABASE_NAME is required');
   const db = makeDb({ envFile: '/dev/null', database, quiet: true });
   try { console.log(JSON.stringify(await measure(db))); }
   finally { await db.destroy(); }
}

module.exports = { measure };
if (require.main === module) main().catch(() => {
   console.error('Name guard measurement failed.');
   process.exitCode = 1;
});
