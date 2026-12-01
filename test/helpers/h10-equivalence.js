'use strict';
const crypto=require('crypto');
// SQL rowsets without ORDER BY have no stable presentation order (the old
// readers themselves change with parallel scan scheduling). Canonicalize those
// sets and object keys only. Every value, type, record and calculated decimal is
// retained; ordered public reports are compared separately without this step.
const canonical=value=>Array.isArray(value)?value.map(canonical).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))):value && typeof value==='object' && !(value instanceof Date)?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const bytes=value=>JSON.stringify(canonical(value));
const digest=value=>crypto.createHash('sha256').update(bytes(value)).digest('hex');
// Time Allocation gained an additive `effort` block after the original readers
// were frozen. Drop only that key; every earlier field still compares exactly.
const withoutEffort=report=>{if(!report?.effort)return report;const {effort,...original}=report;return original;};
// Pricing inputs gained an additive `statementNumbersByCustomerID` (a2b-D2: every statement
// number before pruning) after the original readers were frozen. Drop only that key.
const withoutStatementNumbers=inputs=>{const {statementNumbersByCustomerID,...original}=inputs;return original;};
// Receipt balance states gained an additive `legacy.writeOffSources` (audit 2, a3b-D1: dated write-offs are
// replayed in historical AR) after the original readers were frozen. Drop only that key.
const withoutWriteOffSources=state=>{if(!state?.legacy || !('writeOffSources' in state.legacy))return state;const {writeOffSources,...legacy}=state.legacy;return {...state,legacy};};
module.exports={canonical,bytes,digest,withoutEffort,withoutStatementNumbers,withoutWriteOffSources};
