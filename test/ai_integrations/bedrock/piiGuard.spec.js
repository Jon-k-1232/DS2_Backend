const { invokeBedrockClaude, invokeBedrockModel, smokeTest, _setClientsForTest } =
   require('../../../src/ai_integrations/bedrock');
const { NATIVE_ID, addNativeModel, removeNativeModel } = require('../../fixtures/nativeClaudeModel');

// Converse (5.5 and GPT ids) and InvokeModel (a test-only model). Names are invented.
const CONVERSE = 'us.anthropic.claude-haiku-5-5';
const paths = [
   ['invokeBedrockModel on Converse', invokeBedrockModel, CONVERSE, false],
   ['invokeBedrockClaude on Converse', invokeBedrockClaude, CONVERSE, true],
   ['invokeBedrockClaude on InvokeModel', invokeBedrockClaude, NATIVE_ID, true]
];

describe('Bedrock PII guard', () => {
   require('../../utils/trackerAiEnv').enableStubbedTrackerAi();
   let sends, uploads, rows;
   const db = table => ({ insert: row => ({ returning: async () => { rows.push({ table, ...row }); return [1]; } }) });
   before(addNativeModel);
   after(removeNativeModel);
   beforeEach(() => {
      sends = 0;
      uploads = 0;
      rows = [];
      const text = '{"ok":true}';
      _setClientsForTest({
         bedrockClient: { send: async () => {
            sends++;
            return { output: { message: { content: [{ text }] } }, body: Buffer.from(JSON.stringify({ content: [{ type: 'text', text }] })) };
         } },
         s3Client: { send: async () => { uploads++; } }
      });
   });
   afterEach(() => _setClientsForTest());

   const options = (modelId, extra) => ({
      modelId, db, accountId: 7, userId: 3, timesheetEntryId: 12, feature: 'category_haiku',
      system: 'Categorize the entry.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Reviewed payroll' }] }], ...extra
   });
   const call = async (invoke, args, throws) => {
      if (!throws) return invoke(args);
      const error = await invoke(args).then(() => null, err => err);
      expect(error).to.be.an('error');
      return error;
   };
   const expectRefusedRow = (status, message) => {
      expect(sends).to.equal(0);
      expect(uploads).to.equal(0);
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ table: 'ai_call_log', provider: 'bedrock', status, error_message: message,
         account_id: 7, user_id: 3, timesheet_entry_id: 12, feature: 'category_haiku', cost_usd: 0, s3_log_key: null });
      expect(JSON.stringify(rows)).not.to.match(/Priya|Raman|Northwind|payroll|Categorize/i);
   };

   for (const [name, invoke, modelId, throws] of paths) {
      describe(name, () => {
         it('blocks a known name in a message and logs neither the text nor the names', async () => {
            const result = await call(invoke, options(modelId, {
               knownNames: ['Priya Raman', 'Northwind Traders', 'Someone Else'],
               messages: [{ role: 'user', content: [{ type: 'text', text: 'payroll for Priya Raman' }] },
                  { role: 'assistant', content: 'noted: Northwind Traders' }]
            }), throws);
            expect(result.status).to.equal('pii_blocked');
            expectRefusedRow('pii_blocked', 'pii_blocked: 2 names');
            expect(JSON.stringify([result.message, result.error])).not.to.match(/Priya|Northwind/);
         });

         for (const system of ['Categorize for Priya Raman.', [{ text: 'Categorize for Priya Raman.' }]]) {
            it(`blocks a known name in a ${typeof system} system prompt`, async () => {
               const result = await call(invoke, options(modelId, { system, knownNames: ['Priya Raman'] }), throws);
               expect(result.status).to.equal('pii_blocked');
               expectRefusedRow('pii_blocked', 'pii_blocked: 1 names');
            });
         }

         it('refuses a call with neither knownNames nor piiFree', async () => {
            for (const extra of [{}, { piiFree: 'yes' }, { knownNames: 'Priya Raman' }]) {
               rows = [];
               const result = await call(invoke, options(modelId, extra), throws);
               expect(result.status).to.equal('pii_unchecked');
               expectRefusedRow('pii_unchecked', 'pii_unchecked: knownNames or piiFree is required');
            }
         });

         it('sends a clean prompt, and a prompt declared free of PII', async () => {
            for (const extra of [{ knownNames: ['Priya Raman'] }, { knownNames: [] }, { piiFree: true }]) {
               const result = await invoke(options(modelId, extra));
               expect(result.status).to.equal('ok');
            }
            expect(sends).to.equal(3);
         });

         it('still checks supplied names when piiFree is also set', async () => {
            const result = await call(invoke, options(modelId, { piiFree: true, knownNames: ['Velloran'], system: 'Reviewed by Velloran' }), throws);
            expect(result.status).to.equal('pii_blocked');
            expect(sends).to.equal(0);
         });
      });
   }

   it('sends both judge attempts when known names occur only in fixed instructions', async () => {
      const judge = require('../../../src/ai_integrations/judge');
      const record = await judge.review({ input: { history: [], notes: 'Reviewed the ledger' },
         knownNames: ['Fields', 'Review', 'Return'], models: [CONVERSE], redact: async redacted => ({ redacted }) });
      // The stub returns schema-invalid JSON, so the second call includes the retry instruction.
      expect(sends).to.equal(2);
      expect(record.reason).to.equal('Invalid judge response');
   });

   it('checks the same fixed wording when it occurs in dynamic data', async () => {
      const { categoryPrompt, SYSTEM_PROMPT, judgeRetryBlock } = require('../../../src/ai_integrations/trackerPrompts');
      const request = data => options(CONVERSE, { system: SYSTEM_PROMPT, knownNames: ['Recent', 'Timesheet', 'Return'],
         messages: [{ role: 'user', content: [categoryPrompt({ refData: {}, redactedRow: {}, ...data }).block] }] });
      expect((await invokeBedrockModel(request({}))).status).to.equal('ok');
      for (const data of [
         { redactedRow: { notes: judgeRetryBlock.text } },
         { refData: { job_types: [{ label: 'Timesheet' }] } },
         { fewShots: [{ sanitized_notes: 'Recent' }] },
         { customerPatterns: { parentJobs: [{ job_description: 'Return' }] } },
         { customerPatterns: { fewShots: [{ dwd: 'Timesheet' }] } }
      ]) expect((await invokeBedrockModel(request(data))).status).to.equal('pii_blocked');
      const mixed = { ...request({}), system: SYSTEM_PROMPT + '\nReviewed by Fields', knownNames: ['Fields'] };
      expect((await invokeBedrockModel(mixed)).status).to.equal('pii_blocked');
      const system = [{ text: SYSTEM_PROMPT }, { text: 'Reviewed records' }];
      expect((await invokeBedrockModel({ ...request({}), system, knownNames: ['Rules', 'Fields'] })).status).to.equal('ok');
      system.push({ text: 'Assigned to Fields' });
      expect((await invokeBedrockModel({ ...request({}), system, knownNames: ['Rules', 'Fields'] })).status).to.equal('pii_blocked');
      expect(sends).to.equal(2);
   });

   it('does not treat message roles or block types as prompt text', async () => {
      const result = await invokeBedrockModel(options(CONVERSE, { knownNames: ['user', 'text'] }));
      expect(result.status).to.equal('ok');
   });

   it('stays blocked when the audit row cannot be written', async () => {
      const broken = () => { throw new Error('db down'); };
      const result = await invokeBedrockModel(options(CONVERSE, { db: broken, knownNames: ['Velloran'], system: 'Reviewed by Velloran' }));
      expect(result.status).to.equal('pii_blocked');
      expect(sends).to.equal(0);
   });

   it('lets the accountless boot probe through in tracker test mode', async () => {
      process.env.TIME_TRACKER_AI_FEATURE_FLAG = 'test';
      process.env.TIME_TRACKER_AI_TEST_ACCOUNT_IDS = '7';
      expect((await smokeTest()).status).to.equal('ok');
      expect(sends).to.equal(1);
   });
});
