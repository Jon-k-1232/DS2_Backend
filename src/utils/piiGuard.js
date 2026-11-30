// Last line of defence for the owner rule "client and staff names are never sent
// to a cloud LLM". Used by every Bedrock call (src/ai_integrations/bedrock).
// Callers must never log the returned names.

const { instructionWords } = require('../ai_integrations/trackerPrompts');

// Single-word names that are also everyday English or accounting words. They are
// ignored on their own; they still count inside a full name ("Will Young").
const ROLE_WORDS = new Set('admin administrator office staff shared services service billing support test system user team accounting payroll reception owner manager intern firm'.split(' '));
const STOPLIST = new Set([
   ...ROLE_WORDS,
   'bill', 'will', 'mark', 'grant', 'rich', 'may', 'june', 'april', 'august', 'page', 'case', 'cash', 'chase',
   'bank', 'trust', 'ford', 'park', 'hall', 'young', 'king', 'price', 'cost', 'rose', 'joy', 'hope', 'faith', 'grace',
   'frank', 'gay', 'wade', 'cole', 'lane', 'dean', 'bond', 'gold', 'best', 'love', 'wise'
]);
const MIN_SINGLE_NAME_LENGTH = 4;
// Shorter phrases are placeholders or initials ("N/A", "A.J."), not full names.
const MIN_PHRASE_LETTERS = 3;
const TRAILING_LEGAL_FORM = /(?:[\s,]+(?:llc|l\.l\.c\.|inc|incorporated|corp|corporation|ltd|limited|llp|pllc|plc|pc|pa|lp)\.?)+$/i;

// Words separated by single spaces, padded so that a substring search
// can only match whole words. Accents are ignored.
const _words = (value, apostrophe) => ' ' + String(value)
   .normalize('NFKD')
   .replace(/\p{M}/gu, '')
   .replace(/['’‘`]/g, apostrophe)
   .replace(/[^\p{L}\p{N}]+/gu, ' ')
   .trim() + ' ';
// Both readings of an apostrophe: "Smith's" contains "smith"; "O'Brien" matches "OBrien".
const _readings = value => [_words(value, ' '), _words(value, '')];

// Prompts embed JSON, where a newline before a name is the two characters "\n".
const _unescapeJson = text => text
   .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
   .replace(/\\[bfnrt]/g, ' ');

// The name as written, "First Last" for "Last, First", and a business name
// without its legal form.
const _spellings = name => {
   const out = [name];
   const bare = name.replace(TRAILING_LEGAL_FORM, '');
   if (bare !== name) out.push(bare);
   const parts = bare.split(',');
   if (parts.length === 2 && parts.every(part => part.trim())) out.push(`${parts[1]} ${parts[0]}`);
   return out;
};

const _isSearchable = joined => {
   const word = joined.trim();
   if (!/\p{L}/u.test(word)) return false;
   if (word.includes(' ')) return word.replace(/ /g, '').length >= MIN_PHRASE_LETTERS;
   return (word.match(/\p{L}/gu) || []).length >= MIN_SINGLE_NAME_LENGTH && !STOPLIST.has(word);
};

const isEligibleName = value => typeof value === 'string' && _isSearchable(_words(value, '').toLowerCase());

/**
 * Names from `names` that appear in `text` as whole words, ignoring case,
 * punctuation and spacing. Multi-word names match as phrases. Single words match
 * only when eligible. Ordinary words also require an uppercase initial.
 * @param {string} text
 * @param {string[]} names
 * @returns {string[]}
 */
const findKnownNames = (text, names, ordinaryWords = instructionWords) => {
   if (!text || !Array.isArray(names) || !names.length) return [];
   const source = String(text);
   const sources = source.includes('\\') ? [source, _unescapeJson(source)] : [source];
   const capitalized = new Set();
   const haystacks = sources.map(value => _readings(value).map(reading => {
      for (const word of reading.trim().split(' ')) {
         if (/^\p{Lu}/u.test(word)) capitalized.add(word.toLowerCase());
      }
      return reading.toLowerCase();
   }));
   const found = new Set();
   for (const name of new Set(names)) {
      if (typeof name !== 'string') continue;
      const hit = _spellings(name).some(spelling => {
         const needles = _readings(spelling).map(reading => reading.toLowerCase());
         if (ordinaryWords.has(spelling.trim().toLowerCase()) && !capitalized.has(needles[1].trim())) return false;
         // Judge length and the stoplist on the joined reading, so "Al's" stays one short word.
         if (!_isSearchable(needles[1])) return false;
         return needles.some((needle, reading) => needle.trim() && haystacks.some(haystack => haystack[reading].includes(needle)));
      });
      if (hit) found.add(name);
   }
   return [...found];
};

module.exports = { findKnownNames, isEligibleName, STOPLIST, ROLE_WORDS };
