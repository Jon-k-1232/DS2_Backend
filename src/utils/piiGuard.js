// Last line of defence for the owner rule "client and staff names are never sent
// to a cloud LLM". Used by every Bedrock call (src/ai_integrations/bedrock).
// Callers must never log the returned names.

// Single-word names that are also everyday English or accounting words. They are
// ignored on their own; they still count inside a full name ("Will Young").
const STOPLIST = new Set([
   'bill', 'billing', 'will', 'mark', 'grant', 'rich', 'may', 'june', 'april', 'august', 'page', 'case', 'cash', 'chase',
   'bank', 'trust', 'ford', 'park', 'hall', 'young', 'king', 'price', 'cost', 'rose', 'joy', 'hope', 'faith', 'grace',
   'frank', 'gay', 'wade', 'cole', 'lane', 'dean', 'bond', 'gold', 'best', 'love', 'wise'
]);
const MIN_SINGLE_NAME_LENGTH = 4;
// Shorter phrases are placeholders or initials ("N/A", "A.J."), not full names.
const MIN_PHRASE_LETTERS = 3;
const TRAILING_LEGAL_FORM = /(?:[\s,]+(?:llc|l\.l\.c\.|inc|incorporated|corp|corporation|ltd|limited|llp|pllc|plc|pc|pa|lp)\.?)+$/i;

// Lowercase words separated by single spaces, padded so that a substring search
// can only match whole words. Accents are ignored.
const _words = (value, apostrophe) => ' ' + String(value)
   .normalize('NFKD')
   .replace(/\p{M}/gu, '')
   .toLowerCase()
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
   return word.length >= MIN_SINGLE_NAME_LENGTH && !STOPLIST.has(word);
};

/**
 * Names from `names` that appear in `text` as whole words, ignoring case,
 * punctuation and spacing. Multi-word names match as phrases. Single words match
 * only when at least 4 characters long and not in STOPLIST.
 * @param {string} text
 * @param {string[]} names
 * @returns {string[]}
 */
const findKnownNames = (text, names) => {
   if (!text || !Array.isArray(names) || !names.length) return [];
   const source = String(text);
   const sources = source.includes('\\') ? [source, _unescapeJson(source)] : [source];
   const haystacks = sources.map(_readings);
   const found = new Set();
   for (const name of new Set(names)) {
      if (typeof name !== 'string') continue;
      const hit = _spellings(name).some(spelling => {
         const needles = _readings(spelling);
         // Judge length and the stoplist on the joined reading, so "Al's" stays one short word.
         if (!_isSearchable(needles[1])) return false;
         return needles.some((needle, reading) => needle.trim() && haystacks.some(haystack => haystack[reading].includes(needle)));
      });
      if (hit) found.add(name);
   }
   return [...found];
};

module.exports = { findKnownNames, STOPLIST };
