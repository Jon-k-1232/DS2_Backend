/**
 * Non-work time: vacation / PTO / holidays / sick time / lunch / out-of-office
 * / personal time. Prod trackers carried rows like "Sick Day — 480 min",
 * "Holiday — Memorial Day — 480 min" and "Personal Appointment — Barber shop"
 * that were auto-inserted as BILLABLE transactions. A row flagged here must
 * never become a billable transaction.
 *
 * Detection is deliberately narrow so real client work that merely mentions
 * these words stays billable ("calculated sick pay for client payroll",
 * "discussed her vacation schedule", "2025 Personal Tax Return"):
 *   - Category / Entity: the WHOLE cell is a non-work label, optionally with a
 *     qualifier ("Vacation", "Vacation Day", "Sick Day", "PTO", "Holiday",
 *     "Personal Appointment", "Lunch Break", "Out of Office").
 *   - Notes: the note STARTS with a non-work phrase that is not immediately
 *     followed by a work object ("sick pay", "holiday schedule", "lunch
 *     meeting with client" are work).
 */
const _norm = value =>
   String(value == null ? '' : value)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

// 'doctor' is in the lead group (not just tacked on as a qualifier) so a bare
// "Doctor" category/entity cell also counts, matching how 'personal' behaves
// with no qualifier; "Doctor Appointment" (the real template's category —
// test/fixtures — and prod trackers) matches via the existing 'appointment'
// qualifier below.
const LABEL_RE = /^(?:paid )?(paid time off|pto|vacation|holiday|sick|lunch|out of (?:the )?office|ooo|personal|doctor)(?: (?:day|days|time|leave|hours?|hrs?|break|appointment|appt|errand|off|request|visit))*$/;

// 'doctor' requires a qualifier here (appointment/appt/visit) — unlike the
// category/entity label check above, a free-text note that merely STARTS with
// "Doctor" is too generic to assume non-work (e.g. "Doctor's office wants an
// updated W-9" is billable client work). _norm() has already turned any
// apostrophe into a space by the time this regex runs, so "Doctor's
// Appointment" arrives as "doctor s appointment" — the optional " s" below
// accounts for that.
const NOTES_LEAD_RE = /^(paid time off|pto|vacation|holiday|sick(?: day| leave| time)?|lunch(?: break)?|out of (?:the )?office|ooo|personal (?:appointment|appt|day|time|leave|errand)|doctor(?:s| s)? (?:appointment|appt|visit))(?: (.*))?$/;

// Words that, right after the lead phrase, mean the note is ABOUT the topic
// (client payroll, notices, scheduling) rather than the employee being off.
const WORK_OBJECT_WORDS = new Set([
   'pay', 'payroll', 'paycheck', 'paychecks', 'bonus', 'bonuses', 'accrual', 'accruals', 'accrued', 'balance', 'balances',
   'policy', 'policies', 'schedule', 'schedules', 'notice', 'notices', 'calendar', 'calendars', 'report', 'reports',
   'form', 'forms', 'calculation', 'calculations', 'calc', 'letter', 'letters', 'sign', 'signs', 'card', 'cards',
   'party', 'observance', 'request', 'requests', 'tracking', 'reconciliation', 'email', 'emails', 'share', 'project', 'projects', 'plan', 'planning',
   // Client work named after the topic: "Vacation rental depreciation", "Holiday Inn payroll".
   'rental', 'rentals', 'property', 'properties', 'home', 'homes', 'house', 'inn', 'resort', 'club', 'condo', 'cabin',
   'depreciation', 'income', 'expense', 'expenses', 'deduction', 'deductions', 'gift', 'gifts', 'return', 'returns',
   'trust', 'estate', 'fund', 'account', 'accounts', 'statement', 'statements', 'invoice', 'invoices', 'fee', 'fees'
]);
const LUNCH_WORK_WORDS = new Set(['with', 'meeting', 'and', 'n', 'presentation', 'seminar']);

const _labelReason = (field, value) => {
   const text = _norm(value);
   if (!text) return null;
   const match = text.match(LABEL_RE);
   return match ? `${field}:${match[1]}` : null;
};

const _notesReason = notes => {
   const text = _norm(notes);
   if (!text) return null;
   const match = text.match(NOTES_LEAD_RE);
   if (!match) return null;
   const lead = match[1];
   const nextWord = (match[2] || '').split(' ')[0];
   if (nextWord && WORK_OBJECT_WORDS.has(nextWord)) return null;
   if (lead.startsWith('lunch') && nextWord && LUNCH_WORK_WORDS.has(nextWord)) return null;
   return `notes:${lead}`;
};

/**
 * @param {{category?:*, entity?:*, notes?:*}} entry
 * @returns {string|null} e.g. 'category:vacation', 'notes:sick day', or null for work
 */
const detectNonWorkReason = (entry = {}) =>
   _labelReason('category', entry.category) || _labelReason('entity', entry.entity) || _notesReason(entry.notes);

const isNonWorkEntry = entry => detectNonWorkReason(entry) !== null;

// Lunch-break rows have always been dropped at upload (they are not time
// worked). Only the Category cell decides this; lunch mentioned elsewhere is
// handled by detectNonWorkReason (kept, non-billable).
const isLunchBreakCategory = category => /^lunch(?: break)?$/.test(_norm(category));

// Match the entire activity. An arbitrary suffix can be a client's name or
// a work product ("salon Bella payroll", "break-even analysis").
const activity = new RegExp([
   /^(?:(?:i )?(?:went to|out for|out to|took|taking|ran|running) (?:the |a |an |my )?)?/.source,
   // The only capturing group: the activity itself.
   '(haircut|hair (?:appointment|appt)|barber|salon|dentist|dental|doctor(?:s| s)?|medical (?:appointment|appt)|' +
      '(?:personal )?errands?|personal (?:affairs|business|matters?|banking)|gym|breaks?|nap|school (?:pick ?up|drop ?off)|family matters?|personal)',
   /(?: (?:appointment|appt|visit|break))?/.source,
   /(?: for (?:my |our )?(?:son|daughter|child|kids|children|self))?/.source,
   /(?: (?:this (?:morning|afternoon)|today|(?:at |for )?\d+(?: \d{2})?\s*(?:am|pm|minutes?|mins?|hours?|hrs?|h|m)))?$/.source
].join(''));
const schoolTrip = /^(?:i )?(?:picked up (?:my |the |our )?(?:kids|children|son|daughter) from school|dropped (?:my |the |our )?(?:kids|children|son|daughter) off at school)$/;
const businessContext = /^(?:practice|office|shop|clinic|even|client|llc|inc|company|corp|partners|sales|tax|accounting|bookkeeping)\b/;

// Every reason the upload refusal can return. The uploader gets one of these
// constants, never cell text: a matched cell can carry names, times and numbers.
// First match wins, so 'personal errand' is listed before 'personal'.
const REASON_LABELS = [
   [/^paid time off/, 'paid time off'],
   [/^pto/, 'pto'],
   [/^vacation/, 'vacation'],
   [/^holiday/, 'holiday'],
   [/^sick/, 'sick'],
   [/^lunch/, 'lunch'],
   [/^(?:out of|ooo)/, 'out of office'],
   [/^hair/, 'haircut'],
   [/^barber/, 'barber'],
   [/^salon/, 'salon'],
   [/^dent/, 'dentist'],
   [/^doctor/, 'doctor'],
   [/^medical/, 'medical appointment'],
   [/errand/, 'errand'],
   [/^gym/, 'gym'],
   [/^break/, 'break'],
   [/^nap/, 'nap'],
   [/^school/, 'school run'],
   [/^family/, 'family matter'],
   [/^personal/, 'personal']
];
const _reasonLabel = matched => REASON_LABELS.find(([pattern]) => pattern.test(matched))?.[1] || 'personal';

/**
 * @param {{category?:*, entity?:*, notes?:*}} cells raw cell values
 * @returns {string|null} a REASON_LABELS label, or null for work
 */
const uploadNonWorkPhrase = ({ category, entity, notes }) => {
   const note = _norm(notes);
   const lunchWork = /^lunch(?: break)? (?:meeting|presentation|seminar|and learn|with (?:a |the )?client)\b/.test(note);
   const wholeLabel = text => {
      const match = text.match(LABEL_RE);
      return match && !(isLunchBreakCategory(text) && lunchWork) ? match[1] : null;
   };
   const wholeActivity = text => text.match(activity)?.[1];
   const label = _norm(category);
   const matched = wholeLabel(label) || wholeActivity(label) || wholeLabel(_norm(entity)) || wholeActivity(note);
   if (matched) return _reasonLabel(matched);
   if (schoolTrip.test(note)) return 'school run';
   const lead = note.match(NOTES_LEAD_RE);
   if (lead && !businessContext.test(lead[2] || '') && _notesReason(note)) return _reasonLabel(lead[1]);
   return null;
};

module.exports = { detectNonWorkReason, isNonWorkEntry, isLunchBreakCategory, uploadNonWorkPhrase };
