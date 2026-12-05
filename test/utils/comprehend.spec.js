const { detectAndRedact, _setClientForTest, _stringFallbackRedact } = require('../../src/utils/comprehend');

describe('comprehend detectAndRedact', () => {
   require('./trackerAiEnv').enableStubbedTrackerAi();
   afterEach(() => _setClientForTest(null));

   it('denies the no-AWS profile and accounts outside the allowlist at the client boundary', async () => {
      let sends = 0;
      _setClientForTest({ send: async () => { sends++; return {}; } });
      for (const [flag, profile] of [['on', 'ds2-sandbox-no-aws'], ['test', 'unit-test']]) {
         const restore = require('./trackerAiEnv').setTrackerAiEnv(flag, profile, '42');
         try {
            const result = await detectAndRedact('Contact user@example.com', { accountId: 7 });
            expect(result).to.include({ usedComprehend: false, redacted: 'Contact [REDACTED_EMAIL]' });
         } finally { restore(); }
      }
      expect(sends).to.equal(0);
   });

   it('redacts entities returned by Comprehend', async () => {
      const fakeClient = {
         send: () => Promise.resolve({
            Entities: [
               { Type: 'NAME', BeginOffset: 7, EndOffset: 16 },
               { Type: 'EMAIL', BeginOffset: 21, EndOffset: 38 }
            ]
         })
      };
      _setClientForTest(fakeClient);
      const { redacted, usedComprehend } = await detectAndRedact('Hello, John Smith at john@example.com');
      expect(usedComprehend).to.equal(true);
      expect(redacted).to.contain('[REDACTED_NAME]');
      expect(redacted).to.contain('[REDACTED_EMAIL]');
      expect(redacted).to.not.contain('John Smith');
      expect(redacted).to.not.contain('john@example.com');
   });

   it('falls back to string-match redaction on Comprehend failure', async () => {
      const fakeClient = { send: () => Promise.reject(new Error('no creds')) };
      _setClientForTest(fakeClient);
      const { redacted, usedComprehend } = await detectAndRedact('Met with Acme Corp via email at sales@acme.com', { knownNames: ['Acme Corp'] });
      expect(usedComprehend).to.equal(false);
      expect(redacted).to.contain('[REDACTED_NAME]');
      expect(redacted).to.contain('[REDACTED_EMAIL]');
      expect(redacted).to.not.contain('Acme Corp');
   });

   it('ignores entity types outside the redaction set', async () => {
      const fakeClient = {
         send: () => Promise.resolve({
            Entities: [
               { Type: 'DATE_TIME', BeginOffset: 0, EndOffset: 5 }
            ]
         })
      };
      _setClientForTest(fakeClient);
      const { redacted } = await detectAndRedact('Today is sunny');
      expect(redacted).to.equal('Today is sunny');
   });

   it('returns text unchanged for empty input', async () => {
      const result = await detectAndRedact('');
      expect(result.redacted).to.equal('');
      expect(result.usedComprehend).to.equal(false);
   });
});

describe('comprehend _stringFallbackRedact', () => {
   it('redacts an email regardless of name list', () => {
      const out = _stringFallbackRedact('Reach me at user@company.com please');
      expect(out).to.contain('[REDACTED_EMAIL]');
   });

   it('redacts a US phone number', () => {
      const out = _stringFallbackRedact('Call (555) 123-4567 today');
      expect(out).to.contain('[REDACTED_PHONE]');
   });

   it('redacts a SSN-like pattern', () => {
      const out = _stringFallbackRedact('SSN 123-45-6789');
      expect(out).to.contain('[REDACTED_SSN]');
   });

   it('redacts known names case-insensitively', () => {
      const out = _stringFallbackRedact('Dealing with ACME corp again', ['Acme Corp']);
      expect(out).to.contain('[REDACTED_NAME]');
   });

   it('redacts the whole client name when the surname appears earlier in the catalog', () => {
      expect(_stringFallbackRedact('Called Amber Quillmere', ['Quillmere', 'Amber Quillmere']))
         .to.equal('Called [REDACTED_NAME]');
   });

   it('preserves short, stoplisted and role words even if supplied directly', () => {
      const text = 'Admin and Amy filed A123 with the Office.';
      expect(_stringFallbackRedact(text, ['', 'a', 'A123', 'and', 'Amy', 'Admin', 'Office'])).to.equal(text);
   });

   it('requires word boundaries around names and full phrases', () => {
      const names = ['Velloran', 'Mossvale Yarn'];
      const text = 'éVelloran Velloran\u0301 Mossvale Yarnmill Mossvale Yarn.';
      expect(_stringFallbackRedact(text, names)).to.equal('éVelloran Velloran\u0301 Mossvale Yarnmill [REDACTED_NAME].');
   });
});
