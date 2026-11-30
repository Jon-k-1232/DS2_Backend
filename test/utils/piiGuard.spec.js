const { findKnownNames, STOPLIST } = require('../../src/utils/piiGuard');

// All names here are invented.
describe('piiGuard findKnownNames', () => {
   const found = (text, name) => findKnownNames(text, [name]).length === 1;

   it('matches whole words only', () => {
      for (const [text, name] of [
         ['Annual filing', 'Al'], ['They can afford it', 'Ford'], ['Reviewed the annual report', 'Anna'],
         ['Martinez ledger', 'Martin'], ['Globexa invoice', 'Globex'], ['Northwind Traderson', 'Northwind Traders']
      ]) expect(found(text, name), `${name} in "${text}"`).to.equal(false);
      expect(found('Called Priya today', 'Priya')).to.equal(true);
   });

   it('ignores case, punctuation, whitespace and accents', () => {
      for (const [text, name] of [
         ['CALLED PRIYA.', 'priya'], ['met with\n\tPriya   Raman, again', 'Priya Raman'], ['re: priya.raman@example.com', 'Priya Raman'],
         ['Northwind-Traders invoice', 'Northwind Traders'], ['Jose called', 'José'], ["Priya's return", 'Priya'],
         ['OBrien letter', "O'Brien"], ['O’Brien letter', "O'Brien"], ['Jakes Plumbing books', "Jake's Plumbing"]
      ]) expect(found(text, name), `${name} in "${text}"`).to.equal(true);
   });

   it('finds a name that follows an escaped newline or is escaped inside JSON', () => {
      const text = JSON.stringify({ notes: 'Called\nPriya\tabout José' });
      expect(findKnownNames(text, ['Priya', 'José'])).to.have.members(['Priya', 'José']);
      expect(found('{"notes":"Jos\\u00e9 called"}', 'José')).to.equal(true);
   });

   it('matches full names as phrases, including the reversed and suffix-free spellings', () => {
      expect(found('Priya reviewed it with Raman', 'Priya Raman')).to.equal(false);
      expect(found('call with Priya Raman', 'Raman, Priya')).to.equal(true);
      expect(found('call with Raman, Priya', 'Raman, Priya')).to.equal(true);
      expect(found('Northwind Traders books', 'Northwind Traders, LLC')).to.equal(true);
      expect(found('Northwind books', 'Northwind Inc.')).to.equal(true);
      expect(found('Will Young called', 'Will Young')).to.equal(true);
      expect(found('call with Al Wu', 'Al Wu')).to.equal(true);
   });

   it('skips single names that are short or on the stoplist', () => {
      expect(found('Al and Bo met', 'Al')).to.equal(false);
      expect(found('Lee called', 'Lee')).to.equal(false);
      expect(found("Al's file", "Al's")).to.equal(false);
      for (const word of STOPLIST) expect(found(`please ${word} this`, word.toUpperCase()), word).to.equal(false);
      expect([...STOPLIST]).to.include.members(['bill', 'billing', 'will', 'mark', 'grant', 'rich', 'may', 'june', 'april',
         'august', 'page', 'case', 'cash', 'chase', 'bank', 'trust', 'ford', 'park', 'hall', 'young', 'king', 'price', 'cost',
         'rose', 'joy', 'hope', 'faith', 'grace', 'frank', 'gay', 'wade', 'cole', 'lane', 'dean', 'bond', 'gold', 'best',
         'love', 'wise']);
   });

   it('returns each matched name once and tolerates empty or unusable input', () => {
      expect(findKnownNames('Priya and Priya, N/A, 2024', ['Priya', 'Priya', 'N/A', '2024', '', '  ', null, 7, undefined]))
         .to.deep.equal(['Priya']);
      expect(findKnownNames('', ['Priya'])).to.deep.equal([]);
      expect(findKnownNames('Priya', [])).to.deep.equal([]);
      expect(findKnownNames('Priya', undefined)).to.deep.equal([]);
   });
});
