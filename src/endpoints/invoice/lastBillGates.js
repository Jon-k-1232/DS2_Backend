'use strict';
/**
 * The per-client statement gates of invoice-service.applyLastBillGate, expressed
 * as ONE relation so payments / write-offs are read with a single join instead of
 * one OR-branch (and one scalar subquery) per client.
 *
 *   none          no marker, or a marker object with neither created_at nor invoice_date
 *   after_invoice marker.created_at AND marker.customer_invoice_id: created_at is
 *                 compared with the parent row's created_at INSIDE Postgres
 *                 (microsecond precision). A marker invoice that no longer exists
 *                 yields NULL, so no rows — as the old scalar subquery did.
 *   after_ts      marker.created_at without an id: created_at > bound value
 *   on_or_after   marker.invoice_date, or a string/Date marker: created_at >= bound value
 *
 * The old OR chain emitted one branch per list entry, so a client listed twice
 * (7 and "007" are the same integer) qualified a row if ANY of its gates did. The
 * relation keeps that union with one row per integer client: `unrestricted` (a `none` gate),
 * the weakest strict threshold and the weakest inclusive threshold. `a > t1 OR a > t2`
 * is `a > least(t1, t2)`, and a NULL threshold (missing marker invoice) contributes
 * nothing, so a join can never multiply a ledger row.
 */
const isMarkerObject = marker => typeof marker === 'object' && !(marker instanceof Date);

// customer_id is bound as given; Postgres casts it to an integer, as it did against the column.
const gateRow = (customerId, marker) => {
   const row = { customer_id: customerId, kind: 'none', marker_invoice_id: null, gate_ts: null };
   if (!marker) return row;
   if (isMarkerObject(marker)) {
      if (marker.created_at) {
         return marker.customer_invoice_id
            ? { ...row, kind: 'after_invoice', marker_invoice_id: marker.customer_invoice_id }
            : { ...row, kind: 'after_ts', gate_ts: marker.created_at };
      }
      return marker.invoice_date ? { ...row, kind: 'on_or_after', gate_ts: marker.invoice_date } : row;
   }
   return { ...row, kind: 'on_or_after', gate_ts: marker };
};

// FROM-item `gate` (customer_id, unrestricted, after_ts, from_ts), one row per integer client.
// Timestamps are bound as parameters (not JSON) so a Date reaches Postgres exactly as it
// did when it was bound against the column.
const buildGateRelation = (customerIDs, markers) => {
   const seen = new Set();
   const rows = [];
   customerIDs.forEach(id => {
      if (seen.has(String(id))) return;
      seen.add(String(id));
      rows.push(gateRow(id, markers[id]));
   });
   if (!rows.length) return { rows, bindings: [], sql: '' };
   return {
      rows,
      bindings: rows.flatMap(r => [r.customer_id, r.kind, r.marker_invoice_id, r.gate_ts]),
      sql: `(SELECT g.customer_id,
            bool_or(g.kind = 'none') AS unrestricted,
            min(CASE g.kind WHEN 'after_invoice' THEN gate_invoice.created_at WHEN 'after_ts' THEN g.gate_ts END) AS after_ts,
            min(CASE g.kind WHEN 'on_or_after' THEN g.gate_ts END) AS from_ts
         FROM (VALUES ${rows.map(() => '(?::int, ?::text, ?::int, ?::timestamp)').join(', ')}) AS g(customer_id, kind, marker_invoice_id, gate_ts)
         LEFT JOIN customer_invoices AS gate_invoice ON gate_invoice.customer_invoice_id = g.marker_invoice_id
         GROUP BY g.customer_id) AS gate`
   };
};

const gatePredicate = createdAtColumn =>
   `(gate.unrestricted OR ${createdAtColumn} > gate.after_ts OR ${createdAtColumn} >= gate.from_ts)`;

/**
 * The gate for one ledger table: `join(query)` adds the relation, `predicate` is the
 * WHERE condition on `<table>.created_at`. An empty client list has no per-client gate,
 * as before: no join and an always-true predicate, so the caller's account filter (and
 * veto) still decide.
 */
const lastBillGate = (customerIDs, markers, table) => {
   const { rows, bindings, sql } = buildGateRelation(customerIDs, markers);
   return {
      rows,
      join: query => (rows.length ? query.joinRaw(`JOIN ${sql} ON gate.customer_id = ${table}.customer_id`, bindings) : query),
      predicate: rows.length ? gatePredicate(`${table}.created_at`) : 'true'
   };
};

module.exports = { gateRow, buildGateRelation, gatePredicate, lastBillGate };
