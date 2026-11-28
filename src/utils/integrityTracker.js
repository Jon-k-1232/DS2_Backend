'use strict';
// Per-connection record of which clients' books a database transaction changed (domino guard).
//
// The only reliable place to learn that a transaction really committed is the connection itself:
// a knex "transaction" object also settles when a SAVEPOINT is released, even if the outer
// transaction later rolls back. The query hook (utils/auditContext) reports the control
// statements it sees, in order, and this module keeps a stack of frames per connection:
//
//   BEGIN                   opens the outer frame
//   SAVEPOINT x             opens a frame; work noted after it belongs to that frame
//   RELEASE x               merges the frame (and any above it) into its parent
//   ROLLBACK TO x           DISCARDS the work noted since x was set (the savepoint itself stays)
//   COMMIT                  hands every surviving scope to the sink, once
//   ROLLBACK                discards everything
//
// Pure and synchronous: no database, no timers. The sink (integrityHook) queues the checks.
const states = new WeakMap(); // connection -> { frames: [{ name, scopes: Map }] }
let sink = null;

const unquote = name => String(name || '').replace(/^"|"$/g, '');
const PATTERNS = [
   ['rollbackTo', /^\s*rollback\s+(?:work\s+|transaction\s+)?to\s+(?:savepoint\s+)?("?[\w$]+"?)/i],
   ['rollback', /^\s*(?:rollback|abort)\b/i],
   ['begin', /^\s*(?:begin|start\s+transaction)\b/i],
   ['savepoint', /^\s*savepoint\s+("?[\w$]+"?)/i],
   ['release', /^\s*release\s+(?:savepoint\s+)?("?[\w$]+"?)/i],
   ['commit', /^\s*(?:commit|end)\b/i]
];

/** Which transaction control statement is this? Returns { kind, name } or null for an ordinary query. */
function classify(sql) {
   if (typeof sql !== 'string') return null;
   for (const [kind, re] of PATTERNS) {
      const m = re.exec(sql);
      if (m) return { kind, name: m[1] ? unquote(m[1]) : null };
   }
   return null;
}

const scopeKey = s => `${s.accountId}:${s.customerId}`;
function mergeInto(map, scope) {
   const existing = map.get(scopeKey(scope));
   const entityIds = new Set([...(existing ? existing.entityIds : []), ...(scope.entityIds || [])]);
   map.set(scopeKey(scope), { accountId: scope.accountId, customerId: scope.customerId, entityIds });
}
const frameIndex = (state, name) => { for (let i = state.frames.length - 1; i > 0; i--) if (state.frames[i].name === name) return i; return -1; };

/** Record that the client's books (in this business, when known) changed inside the connection's open transaction. */
function note(connection, { accountId, customerId, entityId = null, entityIds = [] }) {
   const state = connection && states.get(connection);
   if (!state) return false; // no tracked transaction on this connection
   // A write across businesses (a credit transfer, a split opening balance) names every business it touched.
   const named = [...(entityId == null ? [] : [entityId]), ...(entityIds || [])].map(Number).filter(n => Number.isInteger(n) && n > 0);
   mergeInto(state.frames[state.frames.length - 1].scopes, { accountId, customerId, entityIds: named });
   return true;
}

/** Feed one SUCCESSFUL control statement. Returns the scopes to queue (only for the outer COMMIT), otherwise []. */
function observe(connection, control) {
   if (!connection || !control) return [];
   const state = states.get(connection);
   switch (control.kind) {
      case 'begin':
         states.set(connection, { frames: [{ name: null, scopes: new Map() }] });
         return [];
      case 'savepoint':
         if (state) state.frames.push({ name: control.name, scopes: new Map() });
         return [];
      case 'release': {
         const at = state ? frameIndex(state, control.name) : -1;
         if (at < 1) return [];
         const merged = state.frames.splice(at);
         const parent = state.frames[state.frames.length - 1];
         for (const frame of merged) for (const scope of frame.scopes.values()) mergeInto(parent.scopes, scope);
         return [];
      }
      case 'rollbackTo': {
         const at = state ? frameIndex(state, control.name) : -1;
         if (at < 1) return [];
         state.frames.length = at + 1;       // frames opened after the savepoint are gone
         state.frames[at].scopes = new Map(); // and so is what was noted since it was set
         return [];
      }
      case 'rollback':
         states.delete(connection);
         return [];
      case 'commit': {
         if (!state) return [];
         states.delete(connection);
         const all = new Map();
         for (const frame of state.frames) for (const scope of frame.scopes.values()) mergeInto(all, scope);
         const scopes = [...all.values()].map(s => ({ ...s, entityIds: [...s.entityIds] }));
         if (sink && scopes.length) { try { sink(scopes); } catch (_) { /* never fail a commit */ } }
         return scopes;
      }
      default:
         return [];
   }
}

/** Where committed scopes go (integrityHook installs the queueing sink). */
function setSink(fn) { sink = typeof fn === 'function' ? fn : null; }
const getSink = () => sink;

module.exports = { classify, note, observe, setSink, getSink };
