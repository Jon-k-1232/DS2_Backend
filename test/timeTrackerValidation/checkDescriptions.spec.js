const { checkDescriptions } = require('../../src/timeTrackerValidation/checkDescriptions');
const { _stringFallbackRedact } = require('../../src/utils/comprehend');
const { NATIVE_ID, addNativeModel, removeNativeModel } = require('../fixtures/nativeClaudeModel');

const entry = (source_row, notes) => ({ source_row, notes, date: '04/28/2026', category: 'Tax Return Preparation',
   first_name: 'Sample', last_name: 'Surname' });
const pending = row => entry(row, 'Reviewed Sample quarterly payroll records');
const verdict = (row, adequate = true) => ({ row, adequate,
   reason: adequate ? '' : 'The activity is unclear.', suggestion: adequate ? '' : 'Reviewed quarterly payroll totals.' });
const ok = values => ({ status: 'ok', text: JSON.stringify(values) });

function harness(entries, options = {}) {
   const calls = [];
   const redactions = [];
   const db = table => ({ where: () => ({ distinct: async () => [], select: async () =>
      table === 'users' ? [{ display_name: 'Katherine Velloran', is_user_active: false }] : [] }) });
   const run = () => checkDescriptions({
      entries, accountId: 42, db, mode: 'enforce',
      loadLabels: async (handle, id) => {
         expect(handle).to.equal(db);
         expect(id).to.equal(42);
         return [{ general_work_description: 'Payroll for Katherine' }];
      },
      redact: async (text, { knownNames }) => {
         redactions.push(text);
         expect(knownNames).to.include('Katherine');
         return { usedComprehend: true, redacted: _stringFallbackRedact(text, knownNames) };
      },
      ...options,
      invoke: async request => {
         calls.push(request);
         if (options.invoke) return options.invoke(request);
         const { rows } = JSON.parse(request.messages[0].content);
         return ok(rows.map(r => verdict(r.row)));
      }
   });
   return { run, calls, redactions, db };
}

describe('upload description feedback', () => {
   require('../utils/trackerAiEnv').enableStubbedTrackerAi();
   const primaryKey = 'AI_MODEL_LIGHT';
   let previousPrimary;
   before(() => {
      previousPrimary = process.env[primaryKey];
      process.env[primaryKey] = 'us.anthropic.claude-haiku-5-5';
   });
   after(() => {
      if (previousPrimary === undefined) delete process.env[primaryKey];
      else process.env[primaryKey] = previousPrimary;
   });

   it('off skips all checks', async () => {
      const h = harness([pending(6)], { mode: 'off' });
      expect(await h.run()).to.deep.equal({});
      expect(h.calls).to.be.empty;
      expect(h.redactions).to.be.empty;
   });

   for (const mode of ['warn', 'enforce']) {
      it(mode + ' returns every deterministic problem without invoking the model', async () => {
         const h = harness([entry(6, ''), entry(8, 'on the return'), entry(11, 'Tax return preparation')], { mode });
         const result = await h.run();
         expect(result.lineFeedback.map(f => f.row)).to.deep.equal([6, 8, 11]);
         expect(result.errors?.length || 0).to.equal(mode === 'enforce' ? 3 : 0);
         for (const f of result.lineFeedback) {
            expect(f).to.include({ date: '04/28/2026', problem: 'vague_description' });
            expect(f.reason).to.have.length.within(1, 150);
            expect(f.suggestion).to.have.length.within(1, 150);
         }
         expect(h.calls).to.be.empty;
         expect(h.redactions).to.be.empty;
      });
   }

   it('batches eligible rows by 60 and sends only redacted notes, labels and line numbers', async () => {
      const h = harness(Array.from({ length: 61 }, (_, i) => pending(i + 6)));
      expect((await h.run()).lineFeedback).to.be.empty;
      const payloads = h.calls.map(c => JSON.parse(c.messages[0].content));
      expect(payloads.map(p => p.rows.length)).to.deep.equal([60, 1]);
      expect(payloads[1].rows[0]).to.deep.equal({ row: 66, notes: 'Reviewed [REDACTED_NAME] quarterly payroll records' });
      expect(payloads[0].workDescriptions).to.deep.equal(['Payroll for [REDACTED_NAME]']);
      expect(JSON.stringify(payloads)).not.to.include('Sample');
      expect(h.calls[0]).to.include({ db: h.db, accountId: 42 });
      for (const call of h.calls) expect(call.knownNames).to.include('Katherine');
      expect(h.calls.map(c => c.maxTokens)).to.deep.equal([12300, 1680]);
   });

   it('redacts one row’s uploaded company in another row’s note', async () => {
      const notes = 'Reconciled Mossvale statements';
      const h = harness([{ ...entry(6, notes), company_name: 'Mossvale' }, entry(7, notes)]);
      expect((await h.run()).lineFeedback).to.be.empty;
      const { rows } = JSON.parse(h.calls[0].messages[0].content);
      expect(rows.map(r => r.notes)).to.deep.equal(Array(2).fill('Reconciled [REDACTED_NAME] statements'));
      expect(h.calls[0].knownNames).to.include('Mossvale');
   });

   it('includes names from upload rows that failed the basic checks', async () => {
      const h = harness([{ ...entry(6, ''), employee_name: 'Elara Mosswick' }, entry(7, 'Reviewed quarterly records with mosswick')]);
      const result = await h.run();
      expect(result.lineFeedback.map(f => f.row)).to.deep.equal([6]);
      const { rows } = JSON.parse(h.calls[0].messages[0].content);
      expect(rows).to.deep.equal([{ row: 7, notes: 'Reviewed quarterly records with [REDACTED_NAME]' }]);
   });

   it('withholds a row if its own company survives redaction in a different spelling', async () => {
      const h = harness([{ ...entry(6, 'Reconciled Mossvale-Yarn invoices'), company_name: 'Mossvale Yarn' }]);
      expect((await h.run()).warnings).to.have.length(1);
      expect(h.calls).to.be.empty;
   });

   it('reads fenced JSON on the first call and merges out-of-order verdicts with deterministic feedback', async () => {
      const h = harness([pending(6), entry(7, ''), pending(8)], {
         invoke: () => ({ status: 'ok', text: '```json\n' + JSON.stringify([verdict(8, false), verdict(6, false)]) + '\n```' })
      });
      const result = await h.run();
      expect(result.lineFeedback.map(f => f.row)).to.deep.equal([6, 7, 8]);
      expect(result.errors).to.have.length(3);
      expect(h.calls).to.have.length(1);
   });

   for (const invalid of ['{', '[]', JSON.stringify([verdict(9)]),
      JSON.stringify([{ ...verdict(6), adequate: 'yes' }]), JSON.stringify([{ ...verdict(6), reason: 'x'.repeat(151) }])]) {
      it('retries malformed or schema-invalid output once: ' + invalid.slice(0, 20), async () => {
         let n = 0;
         const h = harness([pending(6)], { invoke: () => ++n === 1 ? { status: 'ok', text: invalid } : ok([verdict(6)]) });
         expect(await h.run()).to.deep.equal({ lineFeedback: [] });
         expect(h.calls).to.have.length(2);
      });
   }

   it('uses the configured fallback after a thrown transport error, and retries its first malformed response', async () => {
      const key = 'AI_MODEL_LIGHT_FALLBACK';
      const previous = process.env[key];
      process.env[key] = NATIVE_ID;
      addNativeModel();
      try {
         let n = 0;
         const h = harness([pending(6)], { invoke: () => {
            n += 1;
            if (n === 1) throw new Error('unavailable');
            return n === 2 ? { status: 'ok', text: '?' } : ok([verdict(6)]);
         } });
         expect(await h.run()).to.deep.equal({ lineFeedback: [] });
         expect(h.calls.slice(1).map(c => c.modelId)).to.deep.equal([process.env[key], process.env[key]]);
         expect(h.calls.map(c => c.maxTokens)).to.deep.equal([1680, 436, 436]);
      } finally {
         removeNativeModel();
         if (previous === undefined) delete process.env[key];
         else process.env[key] = previous;
      }
   });

   const outage = ['The AI description check was unavailable, so only the basic note checks ran.'];
   it('enforce still refuses empty notes when both models fail; the AI-checked rows are only warned about', async () => {
      const h = harness([entry(6, ''), pending(7)], { invoke: () => ({ status: 'error' }) });
      const result = await h.run();
      expect(result.errors).to.deep.equal(['Spreadsheet row 6: Describe the task in at least three meaningful words.']);
      expect(result.lineFeedback.map(f => f.row)).to.deep.equal([6]);
      expect(result.warnings).to.deep.equal(outage);
      expect(h.calls).to.have.length(2);
   });

   it('enforce accepts with a warning when both models fail and every note passed the basic checks', async () => {
      const result = await harness([pending(6), pending(7)], { invoke: () => ({ status: 'error' }) }).run();
      expect(result).to.deep.equal({ warnings: outage, lineFeedback: [] });
   });

   it('warn never refuses, even when both models fail', async () => {
      const result = await harness([entry(6, ''), pending(7)], { mode: 'warn', invoke: () => ({ status: 'error' }) }).run();
      expect(result).not.to.have.property('errors');
      expect(result.warnings).to.deep.equal(outage);
      expect(result.lineFeedback.map(f => f.row)).to.deep.equal([6]);
   });

   it('does not try the fallback after a PII refusal', async () => {
      const h = harness([pending(6)], { invoke: () => ({ status: 'pii_blocked' }) });
      expect((await h.run()).warnings).to.deep.equal(outage);
      expect(h.calls).to.have.length(1);
   });

   for (const fail of [() => { throw new Error('redaction failed'); }, () => ({ usedComprehend: false, redacted: 'unsafe' })]) {
      it('skips all model chunks when any input cannot be redacted', async () => {
         const entries = [...Array.from({ length: 60 }, (_, i) => pending(i + 6)), entry(66, 'Review final payroll records')];
         const h = harness(entries, { redact: text => text.includes('final') ? fail() : { usedComprehend: true, redacted: 'safe' } });
         expect((await h.run()).warnings).to.have.length(1);
         expect(h.calls).to.be.empty;
      });
   }
});
