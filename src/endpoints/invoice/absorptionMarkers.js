'use strict';
// `[absorbed_by:NUMBER@date]` markers, stamped by invoice-service.zeroOutAbsorbedInvoices.
// a2b-D2: one rule for the Create Invoice engine, Account Audit and AR. A current chain
// whose parent or latest snapshot is marked absorbed by a statement that exists (in this
// client and business) is carried by that statement: its own remaining is not counted
// again, even when a stale snapshot still shows a balance. With no absorber the chain
// keeps its balance and the client is flagged (legacy-obligations.ledgerInconsistency).
const absorberNumbers = (...rows) => rows.flatMap(row => [...String(row?.notes || '').matchAll(/\[absorbed_by:([^@\]]+)/g)].map(m => m[1]));
// `rows`: the chain's parent and latest snapshot. `statementNumbers`: a Set of the
// invoice numbers of the client's parent statements in the business.
const carriedByAbsorber = (rows, statementNumbers) => absorberNumbers(...rows).some(n => statementNumbers.has(n));
module.exports = { absorberNumbers, carriedByAbsorber };
