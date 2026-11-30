const { loadAccountKnownNames, rowKnownNames } = require('../../src/utils/piiRedactor');
const { findKnownNames } = require('../../src/utils/piiGuard');
const { _stringFallbackRedact } = require('../../src/utils/comprehend');

describe('account-wide known names', () => {
   const tables = {
      customers: [{ account_id: 1, is_customer_active: false, is_commercial_customer: false,
         display_name: 'Quillmere, Amber', customer_name: 'Amber Quillmere' },
         { account_id: 1, is_commercial_customer: false, display_name: 'Li, Azura' },
         { account_id: 1, is_commercial_customer: false, display_name: 'Mosswick Jr., Elara' },
         { account_id: 1, display_name: 'and', business_name: 'Office' }],
      users: [{ account_id: 1, is_user_active: false, display_name: 'Katherine M. Velloran' },
         { account_id: 1, display_name: 'Will Thistlemere' }, { account_id: 1, display_name: 'Brackenfell, Amy' },
         { account_id: 1, display_name: 'Admin Maribel Larkhaven' },
         { account_id: 1, display_name: 'Billing Admin' }, { account_id: 1, display_name: 'Manager, Office, CPA' },
         { account_id: 1, display_name: 'Shared Services' }, { account_id: 1, display_name: 'Grant Support' },
         { account_id: 1, display_name: 'Will May, CFP' },
         { account_id: 2, display_name: 'Serena Farwind' }],
      timesheet_entries: [{ account_id: 1, employee_name: 'Frostvale, Silvana',
         first_name: 'Summer', last_name: 'Fernwick', company_name: 'Mossvale Yarn' },
         { account_id: 1, first_name: 'Novara', last_name: 'Ng' }]
   };
   function fixture() {
      let reads = 0;
      const db = table => ({ where: scope => {
         expect(Object.keys(scope)).to.deep.equal(['account_id']);
         expect(['customers', 'users']).to.include(table);
         return { select: () => { reads++; return tables[table].filter(r => r.account_id === scope.account_id); } };
      } });
      return { db, reads: () => reads };
   }

   it('redacts and guards eligible first and last names from inactive clients and staff', async () => {
      const names = await loadAccountKnownNames(fixture().db, 1);
      for (const part of ['Amber Quillmere', 'Amber', 'Quillmere', 'Azura', 'Katherine', 'Velloran', 'Amy Brackenfell',
         'Maribel', 'Larkhaven']) {
         expect(findKnownNames(part, names)).not.to.be.empty;
         expect(_stringFallbackRedact(part, names)).to.equal('[REDACTED_NAME]');
      }
      expect(findKnownNames('Serena', names)).to.be.empty;
   });

   it('requires capitals for instruction and reference words but still protects lowercase staff names', () => {
      const { ordinaryWordsForRefs } = require('../../src/ai_integrations/trackerPrompts');
      const words = ordinaryWordsForRefs({ general_work_descriptions: [{ label: 'Meadows filing' }],
         job_types: [{ label: 'Brooks reconciliation' }], job_categories: [{ label: 'Parks reports' }] });
      const names = rowKnownNames({ employee_name: 'Elara Fields' }).concat(['Meadows', 'Brooks', 'Parks']);
      for (const surname of ['Fields', 'Meadows', 'Brooks', 'Parks']) {
         const lowercase = surname.toLowerCase();
         const note = `Updated ${lowercase} with ${surname} and elara`;
         expect(_stringFallbackRedact(note, names, undefined, words)).to.equal(
            `Updated ${lowercase} with [REDACTED_NAME] and [REDACTED_NAME]`);
         expect(findKnownNames(`Updated ${lowercase}`, names, words)).to.be.empty;
         expect(findKnownNames(note, names, words)).to.have.members([surname, 'Elara']);
      }
      expect(findKnownNames('elara fields', names, words)).to.include('Elara Fields');
   });

   it('strips suffixes from a client surname before the comma', async () => {
      const names = await loadAccountKnownNames(fixture().db, 1);
      expect(names).to.include.members(['Mosswick', 'Elara']);
      expect(_stringFallbackRedact('Called mosswick', names)).to.equal('Called [REDACTED_NAME]');
   });

   it('keeps free-text company, employee and client names local to their timesheet row', async () => {
      const names = await loadAccountKnownNames(fixture().db, 1);
      const local = rowKnownNames(tables.timesheet_entries[0]);
      for (const value of ['Mossvale Yarn', 'Frostvale', 'Silvana', 'Summer', 'Fernwick']) {
         expect(names).not.to.include(value);
         expect(_stringFallbackRedact(value, names)).to.equal(value);
         expect(_stringFallbackRedact(value, local)).to.equal('[REDACTED_NAME]');
      }
   });

   it('ignores staff display names made entirely of role words or stoplisted words', async () => {
      const names = await loadAccountKnownNames(fixture().db, 1);
      for (const [display, phrase] of [
         ['Billing Admin', 'billing admin'], ['Manager, Office, CPA', 'office manager'],
         ['Shared Services', 'shared services'], ['Grant Support', 'grant support'], ['Will May, CFP', 'will may']
      ]) {
         for (const list of [names, rowKnownNames({ employee_name: display })]) {
            expect(list).not.to.include(display);
            expect(findKnownNames(phrase, list)).to.be.empty;
            expect(_stringFallbackRedact(phrase, list)).to.equal(phrase);
         }
      }
   });

   it('excludes short names, stopwords and standalone role words from both lists', async () => {
      const row = { first_name: 'and', last_name: 'Amy', employee_name: 'Admin Maribel', company_name: 'Office' };
      const lists = [await loadAccountKnownNames(fixture().db, 1), rowKnownNames(row)];
      for (const word of ['and', 'Amy', 'Li', 'Admin', 'Office', 'Will']) {
         for (const names of lists) {
            expect(names).not.to.include(word);
            expect(_stringFallbackRedact(word, names)).to.equal(word);
            expect(findKnownNames(word, names)).to.be.empty;
         }
      }
   });

   it('shares concurrent reads per account and refreshes at five minutes', async () => {
      const { db, reads } = fixture();
      const now = Date.now;
      let clock = 1000;
      Date.now = () => clock;
      try {
         const [first, same] = await Promise.all([loadAccountKnownNames(db, 1), loadAccountKnownNames(db, 1)]);
         expect(same).to.equal(first);
         const firstLoadReads = reads();
         expect(firstLoadReads).to.equal(2);
         const second = await loadAccountKnownNames(db, 2);
         expect(second).to.include('Serena');
         expect(second).not.to.include('Katherine');
         clock += 299999;
         expect(await loadAccountKnownNames(db, 1)).to.equal(first);
         clock++;
         expect(await loadAccountKnownNames(db, 1)).not.to.equal(first);
         expect(reads()).to.equal(3 * firstLoadReads);
      } finally { Date.now = now; }
   });
});
