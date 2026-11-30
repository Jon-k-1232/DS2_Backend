// Optional Bedrock-generated executive summary for an audit run.
// Returns null (and logs) on any failure — the audit itself is not blocked.
const { invokeBedrockClaude } = require('../../ai_integrations/bedrock');
const { taskSettings, settingsForModel } = require('../../ai_integrations/modelConfig');
const { _knownNamesFromCatalogs } = require('../../utils/piiRedactor');
const { hasBusinessIndicator } = require('../../utils/fuzzyMatch');

// Trim the audit payload before sending — full ledgers can be hundreds of
// rows. The narrative only needs totals, breakdown summaries, and the
// detected discrepancies.
// No names or free text reach the model: the client is described only by
// kind/status, and retainers only by their amounts (their display names and
// event notes can hold client names). Owner rule: PII is redacted before any
// model call, even on Bedrock.
const RETAINER_NUMBERS = ['retainer_id', 'type_of_hold', 'starting_amount', 'current_amount', 'drawn_to_date', 'refunded_to_date', 'adjustments_to_date', 'transferred_in', 'transferred_out', 'is_active', 'is_cancelled'];
const buildPrompt = result => {
   const compact = {
      customer: { is_commercial: result.customer?.is_commercial ?? null, is_active: result.customer?.is_active ?? null },
      totals: result.totals,
      methodology: result.methodology,
      invoice_breakdown: (result.invoice_breakdown || []).map(b => ({
         invoice_number: b.invoice_number,
         invoice_date: b.invoice_date,
         total: b.parent_total_amount_due,
         paid_against: b.paid_against_invoice,
         writeoffs_against: b.writeoffs_against_invoice,
         expected_remaining: b.expected_remaining,
         actual_remaining: b.actual_remaining_used,
         drift: Math.round((b.expected_remaining - b.actual_remaining_used) * 100) / 100,
         is_paid_in_full_db: b.is_paid_in_full_db
      })),
      retainers: result.retainers && result.retainers.total_chains > 0
         ? {
              total_prepaid_lifetime: result.retainers.total_prepaid_lifetime,
              retainer_available: result.retainers.retainer_available,
              retainer_drawn: result.retainers.retainer_drawn,
              transferred_in_noncash: result.retainers.transferred_in,
              transferred_out_noncash: result.retainers.transferred_out,
              breakdown: (result.retainers.breakdown || []).map(r => Object.fromEntries(RETAINER_NUMBERS.map(k => [k, r[k] ?? null])))
           }
         : null,
      discrepancies: result.discrepancies
   };
   return JSON.stringify(compact);
};

const SYSTEM = `You are an independent accounting auditor reviewing one customer's billing ledger.
You will receive a JSON audit payload with totals, per-invoice breakdown, and detected discrepancies.

Write a plain-English executive summary for the accounting team. Be specific with dollar amounts and invoice numbers when they matter. Do NOT speculate about causes you cannot see in the data. If the customer has retainers or deposits on file, mention the currently-available retainer balance and the net position after retainer (audit_balance − retainer_available) when material.

Return STRICT JSON only, no prose outside the object. Schema:
{
  "narrative": "2-4 sentences. Lead with whether the account is clean or has issues, then the actual balance picture in plain terms, then any standout concern.",
  "key_findings": ["short bullet 1", "short bullet 2", ...],   // 2-6 bullets, each under 25 words. Include specific dollar amounts and invoice numbers.
  "recommended_actions": ["actionable bullet 1", ...]          // 1-5 bullets. Concrete next steps (e.g. "Update parent invoice INV-... remaining to $X").
}

Use $ formatting with two decimals. Do not include any other keys.`;

// The names the Bedrock PII guard must not find in the prompt: this customer's
// and the account's staff. Customers have no first/last name columns, so an
// individual's are taken from the full name.
const loadKnownNames = async (db, accountId, customerId) => {
   const [customer, employees] = await Promise.all([
      db('customers').where({ account_id: accountId, customer_id: customerId })
         .first('display_name', 'business_name', 'customer_name', 'is_commercial_customer'),
      db('users').where({ account_id: accountId }).select('display_name')
   ]);
   const individual = customer?.is_commercial_customer === false &&
      ![customer.display_name, customer.customer_name].some(hasBusinessIndicator);
   const parts = individual ? [customer.display_name, customer.customer_name]
      .flatMap(name => String(name || '').split(/[\s,&]+/))
      .filter(part => !['and', 'the'].includes(part.toLowerCase()))
      .map(part => ({ last_name: part })) : [];
   return _knownNamesFromCatalogs([customer, ...parts], employees);
};

const generateAuditNarrative = async ({ auditResult, accountId, userId, db }) => {
   let knownNames;
   try {
      knownNames = await loadKnownNames(db, accountId, auditResult.customer?.customer_id);
   } catch (err) {
      console.warn(`[audit-narrative] skipped, names could not be loaded for the PII check: ${err.message}`);
      return null;
   }
   const payload = buildPrompt(auditResult);
   const messages = [
      {
         role: 'user',
         content: [
            { type: 'text', text: `Audit payload:\n${payload}` }
         ]
      }
   ];

   const primary = taskSettings('audit_narrative');
   const attempt = settings => invokeBedrockClaude({
      ...settings,
      system: SYSTEM,
      messages,
      accountId,
      userId,
      feature: 'account_audit_narrative',
      db,
      knownNames
   });

   try {
      const out = await attempt(primary);
      return shapeResponse(out, primary.modelId);
   } catch (firstErr) {
      // The fallback would get the same prompt, so a PII refusal is final.
      if (['pii_blocked', 'pii_unchecked'].includes(firstErr.status)) return null;
      console.warn(`[audit-narrative] primary model failed (${primary.modelId}): ${firstErr.message}. Trying fallback.`);
      try {
         const out = await attempt(settingsForModel('audit_narrative', primary.fallbackModelId));
         return shapeResponse(out, primary.fallbackModelId);
      } catch (secondErr) {
         console.warn(`[audit-narrative] fallback model also failed: ${secondErr.message}`);
         return null;
      }
   }
};

const shapeResponse = (bedrockOut, modelId) => {
   const j = bedrockOut?.json || {};
   const narrative = typeof j.narrative === 'string' ? j.narrative.trim() : null;
   const findings = Array.isArray(j.key_findings) ? j.key_findings.filter(s => typeof s === 'string') : [];
   const actions = Array.isArray(j.recommended_actions) ? j.recommended_actions.filter(s => typeof s === 'string') : [];
   if (!narrative) return null;
   return {
      narrative,
      findings,
      actions,
      model: modelId,
      cost: bedrockOut?.cost ?? null,
      requestId: bedrockOut?.requestId ?? null
   };
};

module.exports = { generateAuditNarrative, buildPrompt };
