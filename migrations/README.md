# migrations/

## What the files in this directory are

- **`tables.sql`** — the original hand-written base schema ("DS2 Combined
  Schema (final state)"). It was last regenerated 2026-05-26 and reflects the
  schema through roughly migration `016`; it does **not** include `017` or
  `018` (both dated 2026-06-10, after tables.sql's own timestamp), and it
  predates `019` (added 2026-09-22). Treat it as a historical bootstrap
  snapshot, not a live reference — see the drift note below.

- **`schema-snapshot-2026-09-22.sql`** — the **immutable schema baseline through 018**,
  generated straight from the prod copy on the local sandbox:
  ```
  PGPASSWORD=ds2ro pg_dump -h 127.0.0.1 -p 5433 -U ds2_ro -d ds2_local \
    --schema-only --no-owner --no-acl > migrations/schema-snapshot-2026-09-22.sql
  ```
  `ds2_local` (sandbox, port 5433) is a pg_dump of prod taken 2026-09-22, so
  this file records that dated copy's schema — 32 tables, including
  everything `tables.sql` is missing (`customer_rate_agreements`,
  `account_audits`'s narrative/pdf/app-balance columns, the core ledger
  indexes from `017`, etc.). Read it together with forward migrations
  019–022 for the supported current schema; it does not verify live production.
  It's also the base every
  throwaway `ds2_mig_test_*` database is built from for local testing (see
  `test/scripts/helpers/pgHarness.js`).

- **`NNN.description.sql`** (`002`–`022`) — historical incremental changes plus current forward migrations. There is no 001 file. `tables.sql` already includes several historical changes; replaying all numbered migrations on it or the dated snapshot is not a supported fresh build.

## Supported fresh-build baseline and suggestion recovery (F30)

Use the immutable `schema-snapshot-2026-09-22.sql` as the supported clean schema baseline through 018, then apply 019 through042 in order. For the tracked runner, load the snapshot into an empty database, verify that baseline, record `--baseline 18`, and run pending migrations. Never replay historical 002–018 onto this snapshot; some files recreate populated tables.

005 removed three suggestion customer columns later reintroduced outside the numbered history. Migration **022.restore_suggestion_customer_columns.sql** makes that restoration explicit: nullable text entity/display name and integer customer ID with the original customer FK. It is additive/idempotent on the supported snapshot and restores missing columns on a historical-005-shaped database. It preserves existing values but cannot recover values already dropped by 005. `test/scripts/migration-022.spec.js` creates disposable local databases, tests both shapes through every forward migration, exercises the ingestion-shaped upsert and review read, and repeats the forward files to check preservation. No production or production-copy data repair is implied.

## File contract: numbered migrations are plain SQL

All numbered migrations (currently `002`–`042`) must be plain SQL — **no `BEGIN;` / `COMMIT;` / `START
TRANSACTION;` / `END;` line and no psql `\`-meta-command**, outside a
dollar-quoted (`$$...$$`/`$tag$...$tag$`) block. `scripts/migrate.js` owns
the transaction wrapper for every file it runs (together with that file's
`schemaversion` row, so a crash can never leave a migration applied but
unrecorded) and now **sends each file to Postgres byte-for-byte** — no line
stripping. An earlier version of the runner stripped lines that looked like
transaction control, which corrupted any dollar-quoted PL/pgSQL function body
containing its own `BEGIN`/`END` and any multi-line string literal that
happened to contain one of those words on its own line. The runner now
**refuses** (clear error, migration not applied) any file that violates the
contract instead of silently mis-executing it — see `assertPlainSql` in
`scripts/migrate.js`. Applying a file by hand needs the same effect from
`psql` itself: `psql -X -1 -v ON_ERROR_STOP=1 -f migrations/NNN....sql`
(`-1`/`--single-transaction` wraps the whole file in one implicit
`BEGIN`/`COMMIT`, `-X` skips `~/.psqlrc`, `ON_ERROR_STOP=1` stops on the first
error instead of plowing on). `019` in particular takes a table lock
(`LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE`) that only protects the rest of
the file for as long as it's inside a real transaction — always use `-X -1`
with it.

## How migrations are applied

- **Prod (`ds2_prod`)** — always **by hand**, never through `npm run
  migrate`: for each file in order,
  ```
  PGPASSWORD=... psql -h <rds> -U <user> -d ds2_prod -X -1 -v ON_ERROR_STOP=1 -f migrations/NNN.description.sql
  ```
  This command **commits automatically on success** (`-1`/`--single-transaction` is an implicit
  `BEGIN`/`COMMIT` around the whole file, not a dry run). For `019` specifically, review the
  counts it would print first, in a separate rollback rehearsal against the same approved file:
  ```
  PGPASSWORD=... psql -h <rds> -U <user> -d ds2_prod -X -v ON_ERROR_STOP=1 \
    -c BEGIN -f migrations/019.ledger_data_normalization.sql \
    -c "SELECT m.root_id, l.old_value, l.new_value, CASE WHEN l.log_id IS NULL THEN 'SKIPPED' ELSE 'APPLIED' END AS rehearsal_result FROM _m019_reviewed m LEFT JOIN ledger_normalization_log l ON l.migration='019' AND l.table_name='customer_invoices' AND l.column_name='total_payments' AND l.row_id=m.root_id AND l.applied_at=transaction_timestamp() ORDER BY m.root_id" \
    -c ROLLBACK
  ```
  R3 fix (2026-09 second follow-up review): the earlier version of this command rolled back
  before printing anything queryable — `ROLLBACK` also discards the very
  `ledger_normalization_log` rows the paragraph below tells you to inspect, so there was nothing
  left to check by the time the command returned (verified: after a `BEGIN`/file/`ROLLBACK` with
  no audit `SELECT` in between, the eligible row's log count is zero even though the migration DID
  apply and log it before the rollback undid it). The `-c "SELECT ..."` above runs **inside** the
  still-open transaction, after the file and before `ROLLBACK`, so it captures each approved root
  id's `APPLIED`/`SKIPPED` result from the real `_m019_reviewed`/`ledger_normalization_log` state
  while it still exists. **Save that command's output** (redirect it, copy it, whatever your
  process needs) — it is the only record of the rehearsal once `ROLLBACK` runs.

  Check every approved id against that captured audit output, including
  any row the rehearsal SKIPPED because its manifest expectations no longer matched live data —
  a skip is silent (no error), so the only way to know is to compare the manifest against what
  the rehearsal actually logged. The rehearsal takes the same `LOCK TABLE ... IN SHARE ROW
  EXCLUSIVE MODE` as the real run (it's the same file), which blocks other writers to those
  tables for as long as it holds the lock — arrange a maintenance window for it too, not just for
  the committing run.

  This applies to prod's hand-apply process specifically, because prod has no version tracking
  at all (see below) — but the same caution matters on a `schemaversion`-tracked database too:
  pasting new approval rows into `019` **after** a tracked runner has already recorded version
  `19` does not make `019` pending again. `npm run migrate` only ever looks at whether a version
  number is present in `schemaversion`, never at whether the file's own contents changed since —
  it will skip an already-recorded `019` even though the newly-pasted rows have never run. Apply
  the new rows with a separately reviewed follow-up migration, or by hand (`psql -f`, same as
  prod) against that specific database.

  Take a backup first. Prod has **no `schemaversion` tracking table at all**
  — nothing records which of `002`–`022` have already been run there, so
  whoever applies a migration by hand has to know the current state
  themselves. This is also why the several non-idempotent files below are a
  real hazard on prod specifically: a tracked runner would normally refuse to
  re-run an already-applied version, but a manual `psql -f` has no such
  guard. `scripts/migrate.js` hard-refuses to run at all when the resolved
  database name **or host** looks like production (case-insensitive `/prod/i`
  — not just the exact string `ds2_prod`; see `looksLikeProd`), so `npm run
  migrate` rejects those names. This name heuristic does not establish the
  server's real identity — it only catches a name or host that *looks* like
  production; a production server reachable through an opaque, non-matching
  hostname (or a differently-named database that happens to point at prod)
  still needs independent verification before anyone runs anything against
  it.

  **Migration `019`'s total_payments sign flip is fail-closed per row:** it
  flips only the rows listed in the manifest block between the
  `-- accountant-reviewed rows go here` and `-- end of accountant-reviewed rows`
  markers, and only while the live row still matches every expected value in
  its manifest entry (owner, old total, signed net, exact payment-id set, no
  reversal event, no foreign ownership in the chain). The shipped block holds
  the **904 rows reviewed on 2026-09-23** from the 2026-09-22 production
  snapshot (`scripts/review-2026-09/manifest-2026-09-22/` has the review CSV,
  the generator's untouched output and the 14 exceptions left for the
  accountant; the block's own header comment records the decision basis).
  Rehearsed against a clone of that snapshot: 904 APPLIED / 0 SKIPPED. A row
  whose live data drifted since the snapshot is skipped silently and stays on
  the `019-review` list, which is why the rehearsal audit SELECT above must be
  saved and compared against the manifest before the committing run. A
  row is also refused live when a `[reversal of payment #id]` note anywhere
  on the account names one of its payments (the generator only *flags* that
  shape as `possible_misattributed_reversal`; a positive event on the row's
  own chain is excluded outright by both). Regenerating after a newer
  snapshot is **not** a mechanical replace: it needs a new documented
  adoption decision — run the generator against the new copy, strike or
  first resolve every flagged row (the generator emits flagged rows into its
  INSERT block too), re-check the criteria in the block's header comment,
  record the decision in a new `scripts/review-2026-09/manifest-<date>/README.md`,
  then replace the block. The generator command:
  ```
  DS2_ENV_FILE=.env.local DATABASE_NAME=ds2_local node scripts/review-2026-09/positive-total-payments-manifest.js
  ```
  which is read-only and writes into `scripts/review-2026-09/out/`
  (gitignored). Every other step in `019` (transaction_type casing, literal
  `'null'`/`'undefined'` cleanup) is unconditional and runs every time
  regardless of the manifest.

- **Dev (`ds2_dev`) / sandbox** — runs via `npm run migrate`
  (`scripts/migrate.js`, see below). Refuses to touch anything
  production-looking, records what it applies in a `schemaversion` table, and
  is safe to run repeatedly — pending migrations are applied in order, and
  running it again with nothing pending is a no-op.

### Historical: why this isn't `postgrator` anymore

This project used to run `npm run migrate` through `postgrator`
(`postgrator-cli` v7), and that no longer works for a naming reason that has
nothing to do with connection settings: **postgrator requires each file to be
named `<version>.<do|undo>.<description>.sql`.**
`node_modules/postgrator/postgrator.js` (`getMigrations()`) splits every
migration's basename on `.` and only treats it as runnable when the 2nd
segment is literally `do` (or `undo` for rollbacks) — see
`getRunnableMigrations()`'s `migration.action === "do"` filter. Every file in
this directory is named `NNN.description.sql`, i.e. the 2nd segment is the
description, never the literal string `do`. Verified directly (not just read
from source): pointed a fixed `postgrator-config.js` at a fresh throwaway
database, ran `npm run migrate`, and it completed with exit 0 having created
only the bookkeeping `schemaversion` table (`version=0`) — none of
`002`–`019`'s actual `CREATE TABLE`/`ALTER TABLE` ran. No error, no rows
changed, looks like success: a silent no-op.

Fixing that for real would need one of, both out of scope for a data-only
review pass (migration file renames and dependency version pins touch every
migration filename and deserve their own reviewed change):
1. Rename `002.description.sql` → `002.do.description.sql` for every file, or
2. Pin `postgrator`/`postgrator-cli` to a version whose parser accepts the
   current two-part naming (the `do`/`undo` requirement appears to predate
   this project's earliest migrations, going back at least to v3, so there
   may not be a version that helps without also dropping other v7 fixes this
   project wants — check before relying on this).

`postgrator-config.js` still exists (with its own prod refusal and correct
connection settings) in case a future pass revives postgrator via one of the
two fixes above, but **`npm run migrate` does not invoke it** — see the next
section. Until/unless postgrator comes back, `scripts/migrate.js` is the only
thing that runs these files automatically.

postgrator also has no notion of a contiguous version sequence —
`getMaxVersion()` just takes `Math.max()` over whatever version numbers its
glob finds, and there's no file numbered `001` in this directory (`tables.sql`
covers that ground instead, applied once by hand outside any runner). Neither
postgrator nor `scripts/migrate.js` cares about that gap; against a database
at version 0, `002` is simply treated as the first migration above the
current version.

## Known non-idempotent migrations

Inspected every file in `002`–`022` for what happens if it's run a second
time against a database where it already applied cleanly (the scenario that
matters most for prod's by-hand `psql -f` process, which has no tracking
table to prevent a re-run):

| File | Re-run behavior |
|---|---|
| `002.add_ai_time_tracker_transaction_suggestions.sql` | **Errors.** Bare `CREATE TABLE` — no `IF NOT EXISTS`. |
| `007.create_customer_payments_processed.sql` | **Runs clean but destroys data.** Starts with an unconditional `DROP TABLE IF EXISTS customer_payments_processed` before recreating it — a second run silently wipes every row (pending-payment review queue) rather than erroring. The one file here where "idempotent" (no error) would be the wrong thing to want. |
| `009.timesheet_entries_holding_columns.sql` | **Errors.** Four `ADD COLUMN` clauses with no `IF NOT EXISTS`. (Its own backfill `UPDATE ... WHERE hold_reason IS NULL` is fine in isolation — it just never gets reached on a re-run.) |
| `010.create_ai_call_log_and_notifications.sql` | **Errors.** Three bare `CREATE TABLE` (`ai_call_log`, `notifications`, `template_downloads`) plus a bare `ALTER TABLE accounts ADD COLUMN`. |
| `013.create_account_audits.sql` | **Errors.** Bare `CREATE TABLE`. |
| `014.account_audits_add_narrative_and_pdf.sql` | **Errors.** Eight `ADD COLUMN` clauses, no `IF NOT EXISTS`. |
| `015.account_audits_add_app_balance.sql` | **Errors.** Two `ADD COLUMN` clauses, no `IF NOT EXISTS`. |

Everything else (`003`, `004`, `005`, `006`, `008`, `011`, `012`, `016`,
`017`, `018`, `021`) either uses `IF NOT EXISTS` / `IF EXISTS` throughout, or (in
`008`'s case, an `ALTER COLUMN ... TYPE`) is naturally a no-op to re-run.
`019.ledger_data_normalization.sql` is a set of bulk `UPDATE`s that only ever
touch rows still in the "before" state (and a manifest-gated flip that only
ever matches a row still at its expected old value), so it's genuinely
idempotent as its own header comment claims — confirmed by reading each
`WHERE` clause, not just taking the comment's word for it, and by applying it
twice in a row against a throwaway database (second run: zero rows changed,
zero new audit-log rows).
`020.accounts_storage_slug.sql` is also genuinely idempotent, confirmed the
same way (test/scripts/migration-020.spec.js runs it two and three times in a
row against the same database and asserts zero drift): the `ADD COLUMN`/
`CREATE UNIQUE INDEX` lines use `IF NOT EXISTS`, the backfill only targets
rows where `storage_slug IS NULL`, and the collision-resolution step
recomputes collisions from whatever the CURRENT (already-resolved) values
are, so a value that was already made unique on a prior run is never
revisited or reshuffled. That collision-resolution step is a `DO $$ ... $$`
PL/pgSQL loop (added review/full-audit-2026-09 finding 4, Astra round 10),
not the single `UPDATE ... FROM (WITH collisions AS (...))` it started as —
the original single-pass version computed every "resolved" slug from one
static snapshot and never re-checked a suffixed candidate against the table
again, so it could hand two DIFFERENT accounts the same slug (accounts 100
'R10 Foo', 101 'R10_Foo', 102 'R10_Foo_101': 101's naive `_101` suffix landed
on 102's own pre-existing bare slug), which then failed the `CREATE UNIQUE
INDEX` below and rolled back the WHOLE migration inside the `psql -X -1`
transaction. The loop instead resolves one colliding row at a time, in
ascending `account_id` order, walking `_<id>`, then `_<id>_2`, `_<id>_3`, ...
until it finds a candidate nothing else in the table currently holds — see
the migration file's own header comment and
`test/scripts/migration-020.spec.js`'s "cross-collision resolution" describe
block (Astra's exact reproduction, plus a three-way `_<id>_2`/`_<id>_3`
escalation). It is still a `DO` block, not a bare statement, so it remains
plain SQL under this file's contract (the dollar-quoted body is one opaque
token to `scripts/plain-sql.js`'s lexer — see that file's own header
comment) and still runs inside `scripts/migrate.js`'s / `psql -X -1`'s single
transaction, so a failure anywhere in it still rolls back the entire file,
not just this step. The real prod snapshot (`ds2_ref_20260922`) has exactly
one account and cannot hit this at all — confirmed by rehearsing this
migration twice against a fresh `CREATE DATABASE ... TEMPLATE
ds2_ref_20260922` clone (`psql -X -1 -v ON_ERROR_STOP=1 -f`): first run
backfills account 1 to its existing `James_F__Kimmel___Associates` slug,
second run is a byte-for-byte no-op.

`021.tracker_file_owners.sql` (review/full-audit-2026-09, Astra round 13,
finding P2 — see that file's own header comment) is straightforwardly
idempotent: `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`,
no backfill, no data-dependent step — confirmed by
`test/scripts/migration-021.spec.js` running it two and three times in a row
and asserting zero drift in the table's columns, constraints, and rows. It
needs no two-step cutover the way `020` does: it only ADDS a new table that
nothing existing reads or writes, so applying it with the OLD backend code
still serving traffic is always safe, in either order relative to a
deploy — unlike `020`'s `storage_slug NOT NULL`, there is no old code path
that would break once this table exists. Rollout order still matters for a
different reason, though: apply `021` any time after `020` (its own
`buildAccountFolder`/`storage_slug` reasoning is unrelated, but there is no
reason to reorder them) and BEFORE deploying the backend that reads it — the
new backend's buildKeyAuthorizer queries `tracker_file_owners`
unconditionally, so it must exist first. The table starts empty: until
`scripts/timeTracking/backfill-tracker-owners.js` is run with `--apply`
against the target database, every LEGACY (flat or name-keyed) tracker
object is simply unlisted and unreachable (403/omitted, never exposed to the
wrong person) — id-keyed objects (every upload since `020`) are unaffected,
since those are authorized by path structure alone. See
`scripts/review-2026-09/FINAL_REPORT.md` section 6 for the full production
rollout sequence (apply `021` → deploy backend → run the backfill dry run →
review its rows CSV, deleting any line you do not approve → run it with
`--apply --manifest <that reviewed CSV>`). The apply writes exactly the
reviewed rows, bound to the database, bucket and legacy account they were
reviewed against, and refuses if anything drifted since the review. Afterwards reconcile the counts, read back a few rows and check one employee's history, as listed in FINAL_REPORT section 6.

The equivalent runtime allocator for a BRAND-NEW account
(`resolveNewAccountStorageSlug` in `src/utils/storageSlug.js`, called from
`account-service.js`'s `createAccount`) had the same two problems (Astra
round 10, findings 3 and 4): concurrently creating two accounts whose names
sanitize to the SAME base ('R10 Race' / 'R10_Race') let both transactions
read the base slug as free before either had inserted, so both tried to
insert it and one hit `23505`; and even run strictly sequentially, always
trying exactly one `_<id>` candidate with no re-check could still collide
with an unrelated, already-existing account's own bare slug and fail
outright. Fixed with a `pg_advisory_xact_lock` held for the rest of the
creating transaction (serializing allocation the same way
`scripts/migrate.js`'s own `MIGRATE_LOCK_KEY` serializes migration runs) plus
the same walk-until-free candidate search as the loop above, and a
retry-once-after-relocking in `createAccount` as a last-line-of-defence
against the UNIQUE index — see
`test/integration/coverage-account-users-auth-misc.integration.spec.js`'s
`POST /account/createAccount` tests for the two-connection regression and
the occupied-suffixed-candidate regression.

**Cutover order matters for `020` specifically, more than for a typical
additive column.** Deploy it as a genuine two-step, back-to-back cutover,
not "sometime before the next deploy":

1. Apply `020` to the target database (`psql -X -1 -v ON_ERROR_STOP=1 -f
   migrations/020.accounts_storage_slug.sql`) — additive and idempotent, safe
   to run with the OLD backend code still serving traffic (the old code never
   references `storage_slug` at all, so it neither reads nor writes it).
2. Deploy the new backend immediately after, with **no account creation in
   between**. The OLD `account-service.js` inserts a new `accounts` row
   without a `storage_slug` value; before `020`, that's fine (the column
   doesn't exist yet), but the moment `020` has run, that same old INSERT
   fails outright on the new `storage_slug NOT NULL` constraint — a clear,
   loud 500 on `POST /account/createAccount`, not silent corruption or a
   missing/incorrect S3 namespace, but still an avoidable outage for a
   route that (per account-router.js's own comment) has no real caller in
   the current frontend anyway. The NEW backend code requires the column to
   already exist (`resolveNewAccountStorageSlug` reads/writes it
   unconditionally). Neither ordering below is safe to leave in place for
   any length of time: new code before `020` → every `createAccount` 500s on
   `column "storage_slug" does not exist`; old code after `020` with a
   create attempted in the gap → that one attempt 500s on the NOT NULL
   violation above. **Deliberately no default and no trigger were added to
   paper over this gap** — a default would let the OLD code silently insert
   a row with a placeholder/duplicate-prone slug that the NEW code would
   then treat as a real, immutable namespace forever.

Practical takeaway: a `psql -f` that's run twice by accident against prod
will *mostly* fail loudly (relation/column already exists) rather than
corrupt anything — annoying but safe — **except `007`**, which needs a
"has this already run?" check before anyone re-runs it by hand.

## `npm run migrate` runs `scripts/migrate.js` (2026-09-22, revised 2026-09-23)

postgrator was dropped from the npm script because it only recognises
`NNN.do.name.sql` files and therefore never applied any of ours (see
"Historical: why this isn't postgrator anymore" above). `scripts/migrate.js`
applies every pending `migrations/NNN.name.sql` in order and records each in
a `schemaversion(version, name, applied_at)` table.

```bash
DS2_ENV_FILE=.env.dev npm run migrate                 # apply pending migrations to ds2_dev
DS2_ENV_FILE=.env.local DATABASE_NAME=ds2_local node scripts/migrate.js --dry-run
DS2_ENV_FILE=.env.dev node scripts/migrate.js --baseline 18   # once: mark 001..018 applied on a hand-migrated DB
```

Run `--baseline <highest applied>` exactly once on any database that was
migrated by hand before this runner existed (dev is at `018` as of
2026-06-10; prod is never migrated by this script). `--baseline` validates
its argument: it must be `0` or an existing migration version, and (like
every other write path below) it takes the same advisory lock a normal run
does, so it's safe to race against another runner instead of double-inserting
a `schemaversion` row.

What it guarantees, as of the 2026-09-23 revision:
- **Refuses anything production-looking.** Database name *or* host matching
  `/prod/i`, not just the exact string `ds2_prod` — see `looksLikeProd`.
- **`--dry-run` never writes.** Its one lookup transaction runs under `SET
  TRANSACTION READ ONLY` (Postgres itself refuses any write attempted inside
  it — this isn't just a local `if` check), and it never creates the
  `schemaversion` table just to answer "what's pending" — a dry run against a
  brand-new database leaves the database exactly as it found it, including no
  `schemaversion` table.
- **One advisory lock serializes every runner of a database**, for
  bootstrapping/checking `schemaversion`, recording a `--baseline`, and
  applying each pending file — not just the per-file loop. Two runners
  started at the same instant against a brand-new database can't both try to
  `CREATE TABLE schemaversion` or double-insert a version row.
- **Files are sent verbatim** and must satisfy the file contract above
  (`assertPlainSql`) — a file that doesn't is refused outright rather than
  silently corrupted by line-stripping.

## 023 — immutable issued invoices and selected-payment exceptions

`023.sent_invoice_locks.sql` is the next additive migration after 022. It creates seven tables (including the cutover policy), indexes, lock lookup/guard functions and eleven row triggers. It captures no production ledger rows and changes no existing business amounts. Reapplying preserves the original cutover timestamp. At run 1 the migration count spec covered 22 runnable files (002–023); current run 2 adds 024 for 23 files. `test/scripts/migration-023.spec.js` verifies plain SQL, rerun idempotence and trigger installation. Scenario reset includes 023.

Apply by hand, not by changing a past numbered migration or adding BEGIN/COMMIT:

```sh
PGPASSWORD=ds2local psql -h 127.0.0.1 -p 5433 -U ds2 -d ds2_local -X -1 -v ON_ERROR_STOP=1 -f migrations/023.sent_invoice_locks.sql
PGPASSWORD=ds2local psql -h 127.0.0.1 -p 5433 -U ds2 -d ds2_clean -X -1 -v ON_ERROR_STOP=1 -f migrations/023.sent_invoice_locks.sql
PGPASSWORD=ds2local psql -h 127.0.0.1 -p 5433 -U ds2 -d ds2_scenarios -X -1 -v ON_ERROR_STOP=1 -f migrations/023.sent_invoice_locks.sql
```

These three local applications were performed during owner run 1. Future production rollout is documented in `docs/platform/operations.md` and `scripts/review-2026-09/FINAL_REPORT.md` section 6. Pause financial writers across schema/backend/frontend cutover: the old code attempts to update issued parent mirrors that the new triggers prohibit. Do not remove triggers to restore the old edit behavior. Review historical artifact-less statements before rollout; artifact-bearing pre-cutover parents lock conservatively without a business-row backfill.

Migration tests run serially in **ds2_clean**, rebuilding the baseline as needed and restoring the fully migrated clean-room seed afterwards. They do not create arbitrary database names or use the reference database. Fixtures alone may use guarded transaction-local trigger bypass for teardown, deliberate corruption and calendar movement; application code has no such bypass.


## 024 — retainer events and duplicate review

`024.retainer_events_duplicates.sql` follows023. It adds retainer_events, duplicate_flags and duplicate_history, indexes and immutable journal/snapshot guards, and allows event rows in statement membership. No business-row backfill. Plain SQL, no top-level BEGIN/COMMIT, and idempotent. `test/scripts/migration-024.spec.js` checks schema rerun/empty data/guards; migrate count is23 numbered files 002–024. Scenario reset includes024. Local application used `PGPASSWORD=ds2local psql -h 127.0.0.1 -p 5433 -U ds2 -d <ds2_local|ds2_clean|ds2_scenarios> -X -1 -v ON_ERROR_STOP=1 -f migrations/024.retainer_events_duplicates.sql` by hand on each named database. Production cutover remains a future operator step in `docs/platform/operations.md` and FINAL_REPORT section6.

## 025 — optional credit statement selection evidence

`025.credit_statement_selection.sql` adds nullable `invoice_issues.credit_selection_reason`, protected by the existing immutable evidence trigger. No business-row backfill or balance rewrite. It is plain SQL, idempotent and has no BEGIN/COMMIT wrapper. The migration count is24 files (002–025); `test/scripts/migration-025.spec.js` checks rerun/schema/guard/no backfill. Scenario reset and clean-room restoration include025.

Applied by hand on2026-09-25 to each of ds2_local, ds2_clean and ds2_scenarios using `PGPASSWORD=ds2local psql -X -1 -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5433 -U ds2 -d <database> -f migrations/025.credit_statement_selection.sql`. Production application is a separate future authorized step in operations.md and FINAL_REPORT section6.


## 026 — universal audit ledger

After025, apply `026.audit_ledger.sql` with `psql -X -1 -v ON_ERROR_STOP=1 -f`. It is additive/idempotent, adds audit events/chain heads/policy/records/actions, indexes and capture/integrity guards, and changes no existing business rows. Trigger writes are atomic with source writes. Activation time and existing evidence survive reruns. Test with `test/scripts/migration-026.spec.js` in disposable ds2_clean. Do not TRUNCATE or delete evidence for normal maintenance; authorized disposable test resets rebuild their schema. Production needs the coordinated non-owner-role/storage-retention cutover described in docs/platform/operations.md.

## 027 — Client and Full evidence record presentations

`027.audit_record_presentations.sql` adds guarded `audit_records.record_type` (`client` / `full_evidence`), source-archive storage key/SHA-256/byte length, validation constraints and a unique archive-key index. Existing PDFs default to full evidence and keep their bytes; no business rows, captured events or chain hashes are rewritten. Plain SQL, idempotent, no transaction wrapper. The runner count is 26 numbered files (002–027); `test/scripts/migration-027.spec.js` checks reruns, preservation, validation and immutable metadata. The scenario reset and clean-room migration harness automatically discover it as a forward migration.

Applied by hand on 2026-09-25 to ds2_local, ds2_clean and ds2_scenarios at 127.0.0.1:5433 with `PGPASSWORD=ds2local psql -X -1 -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5433 -U ds2 -d <database> -f migrations/027.audit_record_presentations.sql`. Production rollout is a separate future operator step in operations.md and FINAL_REPORT section 6.

## 028–036 — H1 billing businesses and reviewed legacy routing

All nine forward migrations were applied by hand to each authorized local database with `psql -X -1 -v ON_ERROR_STOP=1 -f`; logs are in `docs/decisions/evidence/run-H1`. They are plain SQL, rerunnable and contain no transaction wrapper. The migration count is **35 runnable files (002–036)**. Scenario reset and clean-room restoration discover the complete forward chain; `test/scripts/migration-H1.spec.js` verifies plain SQL, idempotence, guards, exact mapping and append-only audit capture. **037 is next free.**

028 adds businesses, aliases, effective attribution views and held-review evidence. 029 adds integrity, opening routing, idempotency and credit transfers. 030 adds tracker/audit attribution and constraints. 031 fixes imported-payment selection and unused-account teardown. 032 adds reviewed opening slices. 033 fixes generic trigger record-field handling. 034 scopes saved Account Audits. 035 protects default legacy source openings; 036 preserves normal UPDATE behavior outside those openings. Apply 035 and 036 together before resuming writers; do not run the intermediate035 definition in service. No applied migration was edited after execution.

Original account 1 financial/contact/tracker/user fields and row counts are unchanged; audited sidecar insertions and per-client/entity financial reconciliation are enumerated in [H1 results](../docs/decisions/2026-09-26-run-H1-results.md). [Operations](../docs/platform/operations.md#h1-business-cutover) and FINAL_REPORT section14 contain the coordinated future rollout. The old backend must not run against the new write guards. Production application has not been performed.


H2 adds037–041: supported legacy-opening amendment, obligation/receipt/credit tables, statement membership/legacy links, deferred receipt conservation, and client-specific credit lineage. Apply each with the standard `psql -X -1 -v ON_ERROR_STOP=1 -f` command in all three local sandboxes. Their application-time source backfills are explicit reviewed operator steps, not migration-time money changes. See [operations](../docs/platform/operations.md#h2-rollout--corrected-legacy-default-and-receipt-subledger). Next free number042; automatic discovery includes these files; `migrate.spec` expects40 forward files.

## H3 correction schema (042)

Apply `042.invoice_corrections.sql` after041 with `psql -X -1 -v ON_ERROR_STOP=1 -f`. It creates seven immutable audited scoped tables, extends frozen statement membership and receipt conservation to money returned. It is idempotent and has no source-row backfill. Local H3 applies it individually to ds2_local, ds2_clean and ds2_scenarios on127.0.0.1:5433. Scenario reset discovers numbered forward files through042 automatically. The migration inventory now has41 numbered files (002–042). Production rollout is documented, not executed, in `docs/platform/operations.md`.

## H4 recurring schema (043–044)

Inventory: **43 files, 002–044; next free045**. `043.recurring_billing.sql` extends the existing plan table, records immutable legacy cutovers, adds audited unique period occurrences/events and their guards, supports staffless recurring Charges and expands statement membership. It generates no charges. `044.recurring_attribution_materialization.sql` allows only physical materialization of a plan's already effective business.

**Populated legacy order:044 preflight,043,044 idempotently**, each with `psql -X -1 -v ON_ERROR_STOP=1 -f`. A plain numeric043-before044 rollout on legacy null-business plans is refused; do not omit the documented preflight. Both files were applied by hand to ds2_local, ds2_clean and ds2_scenarios. Fresh empty-schema migration discovery runs043 then044; the clean-room/scenario legacy seed is subsequently cut over with043. `test/scripts/migration-H4.spec.js` verifies reruns, guards, unchanged financial rows and conversion. Historical view migrations are replayed at their own schema boundary because later migrations append view columns. See [operations](../docs/platform/operations.md#h4-rollout--recurring-billing) and [H4 results](../docs/decisions/2026-09-26-run-H4-results.md) for exact backfill effects and future deployment steps.

## H5 cost provenance (045/046)

`045.work_cost_snapshots.sql` follows044. At H5 acceptance, the inventory was **45 runnable files, 002–046; next free047**. H9 below advances the inventory to 047 and the next free number to048. It adds captured cost/source/time, actual-duration/source and standard billing-value columns to work and trackers, a unique source-tracker FK and immutable audited `legacy_work_cost_estimates`. New rows capture the actual staff cost once; source posting copies that evidence. Historical rows remain physically unchanged; the migration creates one explicitly estimated/unknown sidecar per original work/tracker row and its system audit event. Rerun inserts nothing already present and never replaces rates.

Applied by hand to ds2_local, ds2_clean and ds2_scenarios at127.0.0.1:5433 using `psql -X -1 -v ON_ERROR_STOP=1 -f migrations/045.work_cost_snapshots.sql`; retained logs are in `docs/decisions/evidence/run-H5`. Scenario reset automatically discovers045/046; the migration inventory spec expects45 and `migration-H5.spec.js` verifies idempotence, unchanged old fields, cost edits and audit/immutability guards. Source provenance requires test teardown to delete posted work before its source tracker. See [operations](../docs/platform/operations.md#h5-rollout--honest-analytics-and-cost-provenance) for the future production procedure. No deployed environment was touched.

`046.reviewed_work_cost_snapshots.sql` is the continuation fix, applied with the same command contract to all three sandboxes. It replaces only the capture function: known tracker employee changes require a reason, ordinary matching preserves the original/unknown rate, and supplied manual minutes retain actual duration. It changes no existing row or audit event. `migration-H5-reviewed-work.spec.js` verifies idempotence, matching, explicit reassignment and unknown rates. Apply046 after045 before enabling writers.

## H9 index and loading rollout (047)

Apply `047.bounded_lookup_indexes.sql` after046 with `psql -X -1 -v ON_ERROR_STOP=1 -f`. This adds five indexes on customer_jobs (account/client and account/family), customers (account/active/name/ID), and retainers (account/date/ID and account/client). It creates no tables or write paths and has **zero business-row, audit-row or backfill effects**, including account1. It is plain idempotent SQL, with no BEGIN/COMMIT and no external service calls. The migration inventory is **46 forward files, 002–047; next free048**. Scenario reset discovers047 and `migration-H9.spec.js` verifies reruns and row preservation.

Local application was performed individually on ds2_local, ds2_clean and ds2_scenarios at127.0.0.1:5433; logs are in `docs/decisions/evidence/run-H9`. Future production procedure: schedule the ordinary index-build lock window, apply047 with the command above, deploy backend and frontend together, restart the backend, and hard-reload existing browser sessions because bootstrap/save shapes changed. Do not run the old frontend with the bounded-response backend. Keep `SEND_REAL_EMAIL` and scheduled automation settings at their reviewed values; local verification always has both false. Recheck <1MB initial JSON, paged jobs/client lookup, committed refresh warning, primary entry/record screens and drift0. No production deployment has been performed by H9.

## H10 —048/049 batched reporting views and lock compatibility

048 first introduced joined work/job views.049 is its required forward correction: joined projections live in `billing_reads`, and original single-table `billing_scope` definitions continue to support row locking. Apply048 immediately followed by049 before deploying H10; never leave writers on048 alone. Every file uses `psql -X -1 -v ON_ERROR_STOP=1 -f`, no file-level BEGIN/COMMIT. Both were manually applied to ds2_local, ds2_clean and ds2_scenarios. No source/audit rows or backfill change; no new index.

Current inventory: **48 forward migrations002–049; next free050**. Scenario reset discovers both; `migration-H10.spec.js` tests reruns, exact view/source preservation and every row-lock mode with a competing physical-row lock. Local evidence and future rollout are in [H10 results](../docs/decisions/2026-09-26-run-H10-results.md) and [operations](../docs/platform/operations.md).

## 051 — immutable uploaded tracker minutes (2026-11-27)

`051.timesheet_uploaded_duration.sql` adds `timesheet_entries.uploaded_duration`: set once on insert, never changed, so re-uploading a tracker after a reviewer corrected its minutes is still recognised as a duplicate. It backfills every existing row from `duration` (rows corrected before 051 keep their corrected minutes as the baseline).

**Apply it last, after the H2 cutover amendment and the legacy obligation derivation.** The backfill writes one audit event per tracker row (32,814 on the 2026-11-28 production copy). The amendment planner counts post-cutover `timesheet_entries` audit events as "financial decisions resumed", so applying 051 first makes the amendment refuse with *"Billing or financial decisions have resumed."* Rehearsed on a local production copy: 019 → 020–049 (044 before 043) → amendment → derivation → 051 succeeds with drift 0. The backfill took 77–173 s locally; include it in the maintenance window.

## 052 — business billability rules

Apply `052.billability_rules.sql` by hand in production after 051, in one transaction with `psql -X -1 -v ON_ERROR_STOP=1 -f`. It adds audited per-business rules, a default-true setting for unlisted work and an optional same-account business owner for job categories. It is safe to re-run. Starter values are applied separately.

## 053 — statement drafts

Apply `053.statement_drafts.sql` by hand in production after 052 and before enabling the new backend, in one transaction (`psql -X -1 -v ON_ERROR_STOP=1 -f`). It creates the audited `statement_drafts` table, its one-open-draft index and its status-transition and no-delete guards. It performs no backfill and is safe to re-run.

Behavior that ships with it:
- **No `workThroughDate`:** API calls without it keep today's billing-day selection.
- **With a `workThroughDate`:** it limits **work lines** only. Recurring fees due by the billing day are always included, whatever the work-through date (owner decision 2026-11-28).
- **UI default:** the end of the previous month.

## 054 — client integrity flags (domino guard)

Apply `054.client_integrity_flags.sql` by hand in production after 053 and before enabling the Phase 3b backend, in one transaction (`psql -X -1 -v ON_ERROR_STOP=1 -f`). It creates the audited `client_integrity_flags` table (columns `flag_id, account_id, billing_entity_id, customer_id, code, detail jsonb, detected_at, resolved_at, resolved_by_user_id, resolution_reason`), a **partial unique index that allows one open flag per account, business, client and code**, and a guard trigger: a flag is never deleted, and the only allowed change is the one-way open → resolved transition (customer and resolver must belong to the flag's account). It performs no backfill and is safe to re-run (`IF NOT EXISTS`, triggers dropped before they are recreated).

Behavior that ships with it:
- **After a committed financial write** for a client, an integrity check is queued in-process, debounced 2 s per client, one running check at a time per account. It never runs inside the request's transaction and a failure is logged, never thrown. It checks: Create invoices, Account audit and AR agree (the per-client form of `scripts/drift-check.js`); no unbilled billable line on a job its business may not bill; tracker-sourced work created after the branch keeps its source; statements issued by the new code have lines plus write-offs equal to charges.
- **A failed check opens a flag.** Finalize, CSV and draft send refuse with 409 for a client+business with an open flag ("Integrity check failed: <code>. Open Explain this account to fix, or an admin can acknowledge with a reason."). An admin can acknowledge with `POST /accountAudit/flags/:flagId/acknowledge/:accountID/:userID` and a reason of 3–500 characters. A check that passes again clears its own open flag; a later failure after an acknowledgement opens a new flag.
- **Daily check.** The whole-account check runs inside the existing 9 AM daily job, behind `RUN_SCHEDULED_AUTOMATIONS` (off unless `'true'` outside production), and sends one notification to the admins summarizing new flags.
- **Activation boundary.** The same file creates the audited, append-only `client_integrity_activation` table (`activation_id, account_id, code, version, activated_at`) and, after its audit and immutability triggers are installed (so the seed is audited), seeds one row per existing account for each invariant (`three_view_drift`, `unbilled_wrong_business_job`, `tracker_source_lost`, `statement_lines_mismatch`). Each account and code is seeded once: a re-run moves no existing boundary and gives an account created since the first run the code's ORIGINAL boundary, which precedes all of that account's data, so a re-run never exempts work the guard already covers (`WHERE NOT EXISTS` on the account and code, plus `ON CONFLICT DO NOTHING`). That original time is kept in the append-only `client_integrity_installation` table (`code, installed_at`), written once on the first run whether or not any account exists yet (a database where an earlier version of 054 already seeded boundaries keeps their earliest `activated_at`), so a first run on an empty database still fixes the boundary that later accounts receive. The two event-based invariants judge only work created, and statements issued, at or after their row's `activated_at`: older history (including statements that already had a priced issue payload before this guard existed) stays visible in Explain as a record to review and can never open a flag that blocks billing. A statement issued at or after the boundary must carry its frozen issue record: one without it (other than a cutover source) is itself a `statement_lines_mismatch` and opens a flag. A row whose `created_at` is NULL is dated by its frozen issue's `issued_at` or its audited insert event; with neither it is undated history, shown in Explain for review and never a flag on that basis alone. The other two judge the current books and clear themselves once fixed. An account with no row has no boundary (a new account's data all counts). Before 054 is applied there is no boundary table at all, and Explain treats every statement without a frozen issue as history. Run 054 at the moment the guard is deployed: that moment is the boundary.
- **Before 054 is applied** the flag lookup finds no table and does not block billing; nothing else changes.
- Checks are off when `NODE_ENV=test` unless `DS2_INTEGRITY_CHECKS=true`.
- `BILLING_LEGACY_WRITEOFF_GATE=true` (only while a deployment still runs the pre-fix write-off gate) makes a pending bill-day write-off count in the Create invoices "Checks" chip.

## 055 — business default job type (2026-11-28)

`055.business_default_job_type.sql` is a separate change; 054 is reserved for the explainer and domino guard. Apply it by hand in production after 052, in one transaction (`psql -X -1 -v ON_ERROR_STOP=1 -f`). It is safe to re-run and does no backfill.

- **What it adds.** `billing_entities.default_job_type_id`, nullable, with a foreign key to `customer_job_types` (`ON DELETE SET NULL`).
- **Guard trigger.** `ds2_entity_default_job_type` refuses a type from another account, or one whose category another business owns (P0400).
- **Audit.** Changes go through the existing `billing_entities` audit capture.
- **Behavior.** It is NULL everywhere after the migration, so nothing changes until an admin sets a default on Billing businesses.

## 056 — tracker standard value rounds 6-minute units up (2026-11-28)

`056.tracker_standard_value_round_up.sql` fixes the tracker standard value. The firm bills in 6-minute units, rounded **up**. 045 and 046 computed `ceil(NEW.duration/6)` on the integer `duration` column. Integer division ran first, so `ceil` never rounded up: a 5-minute row stored $0.00 instead of $7.50 at $75/h, and a 7-minute row stored $7.50 instead of $15.00. 045 and 046 are already applied in production and are not edited.

Apply it by hand after 055 in one transaction (`psql -X -1 -v ON_ERROR_STOP=1 -f`). It is plain SQL with no BEGIN/COMMIT and is safe to re-run.

- **What it changes.** It replaces `ds2_work_cost_snapshot()` with the 046 body, with two changes to the timesheet standard value. The customer-transaction branch is unchanged.
  - It uses `ceil(NEW.duration/6.0)`, so 5, 6, 7 and 12 minutes give 1, 1, 2 and 2 units.
  - It is recomputed only when a billing input changes. 046 recomputed it on every UPDATE. 056 recomputes on INSERT, on a `duration` correction, on a reasoned owner/employee correction (which recaptures the rate), and if the captured `billing_rate_snapshot` differs. Any other UPDATE keeps `OLD.standard_value_snapshot` and ignores a value the caller supplies. Examples: a note edit, or first matching an unknown employee.
- **No backfill, and no trigger is disabled.** Applying it writes no business row and no audit event.
- **Existing rows are not corrected.** There is no supported append-only correction path:
  - **`legacy_work_cost_estimates`:** the 045 tracker estimates were frozen with the truncated value. The table is guarded against UPDATE, DELETE and TRUNCATE (`ds2_audit_immutable`, 045/026) and allows one row per record (`UNIQUE(account_id,table_name,record_id)`), so a corrected row cannot be appended either. Those estimates stay understated by up to one unit per row. Correcting them would need a separately reviewed append-only correction sidecar, and readers (`reporting-model.js`) would have to prefer it. That is out of scope here.
  - **`timesheet_entries.standard_value_snapshot`:** rows written between 045 and 056 keep their stored value. A bulk UPDATE is not an append-only correction. It would also write one audit event per tracker row, which the H2 amendment planner reads as resumed financial decisions (see 051). Disabling `ds2_work_cost_snapshot` to avoid that is not allowed.
- **New rows only. Historical values survive ordinary edits.** A tracker row written before 056 keeps its stored, truncated value through edits that change no billing input, such as a note change. Only a legitimate billing-input correction applies the rounded-up rule to it: a reviewer `duration` correction (at the row's captured rate) or a reasoned owner correction (at the newly captured rate). Each one goes through the normal audited UPDATE. Pre-045 rows have a NULL rate snapshot, so a recompute still gives NULL and reports keep using their estimate.
- **Tests.** `test/scripts/migration-056.spec.js` builds through 044 and writes a 5-minute tracker. It then applies 045–055 in order, so 045 freezes a `legacy_work_cost_estimates` row for that tracker. Next it writes a 5-minute and a 7-minute row under the 046 function. It records the function definition and a baseline of tracker rows, estimates and audit events, then applies 056 once with `psql -X -1` in setup, so every case runs against 056. It checks:
  - the pre-056 rows show the defect: a non-null $0.00 and $7.50;
  - 045 froze a non-null $0.00 estimate for the pre-045 tracker, and that estimate is unchanged after each application of 056;
  - it is plain SQL, and a second application is idempotent;
  - neither application changes a row, estimate or audit event;
  - 5, 6, 7 and 12 minutes give 1, 1, 2 and 2 units;
  - a duration correction recomputes the value at the captured rate;
  - a note edit on the pre-056 5-minute row keeps the exact stored `0.00` (not NULL), even with a supplied value, and writes one valid audit event;
  - a duration correction on the pre-056 7-minute row gives 2 units;
  - a reasoned owner correction recomputes at the new owner's rate;
  - every guard trigger is still enabled.

## 060 — per-job billability

`060.job_billable.sql` adds `customer_jobs.is_billable`, a non-null boolean that defaults to true for existing and new jobs. It exposes the flag in both `billing_scope.customer_jobs` and `billing_reads.customer_jobs`. The existing job audit trigger captures changes to the flag. The migration does not rewrite work lines or issued statements.

There are 58 forward files through 060 (002–060, excluding 050). The billing increment change uses 061.

## 062 — customer_transactions index for the current-cycle job totals

`062.customer_transactions_job_cycle_index.sql` adds one covering index, `customer_transactions_account_customer_job_idx` on `(account_id, customer_id, customer_job_id)` including `transaction_id, billing_entity_id, is_transaction_billable, retainer_id, customer_invoice_id, total_transaction`. `GET /jobs/getActiveCustomerJobs/...?currentCycle=true` totals a client's whole ledger by job version; the index lets Postgres answer that from the index alone, already grouped, instead of fetching every historical transaction of the client from the table. Index only: no data change, no backfill, plain idempotent SQL (`IF NOT EXISTS`), no BEGIN/COMMIT. It takes the ordinary index-build write lock on `customer_transactions` (see the file's header for building it `CONCURRENTLY` by hand). Run `VACUUM (ANALYZE) customer_transactions` afterwards so the visibility map allows index-only scans.

## 064 — audit verification checkpoints

`064.audit_verification_checkpoints.sql` stops the Audit record tab from re-hashing the whole account chain on every open (about 14 s for account 1's 270,591 events on RDS). Apply it by hand after 063 with `psql -X -1 -v ON_ERROR_STOP=1 -f migrations/064.audit_verification_checkpoints.sql`. It is plain SQL with no BEGIN/COMMIT, and it is safe to re-run (`IF NOT EXISTS`, `CREATE OR REPLACE`, triggers dropped before they are recreated).

- **Adds** the append-only `audit_verification_checkpoints` table. Columns: `account_id`, `event_id`, `event_hash`, `event_count`, `mode` (`full`/`incremental`) and `verified_at`; primary key `(account_id, event_id)`.
  - UPDATE, DELETE and TRUNCATE are refused through `ds2_audit_immutable`, as on the 026 evidence tables.
  - It is not audit-captured: checkpoints are verification metadata, not business data.
- **Adds three functions.** `ds2_verify_audit_since_checkpoint` (STABLE, read-only), `ds2_verify_audit_incremental` and `ds2_verify_audit_full_checkpoint`. The last two write a checkpoint after a valid check, unless the transaction is READ ONLY.
- **Unchanged.** `ds2_verify_audit` itself is not changed.
- **No backfill.** The first check of each account after the migration is a full one, and it writes the first checkpoint.
- **Grants.** The runtime role needs INSERT on the new table and EXECUTE on the functions. The default privileges in `scripts/db/app-grants.sql` cover both when the migration owner creates them. Otherwise rerun that script.
- **Behavior and the nightly job.** See [Audit Record verification timing](../docs/platform/audit-ledger.md#verification-timing).
- **Tests.** `test/scripts/migration-064.spec.js` checks the file statically. `test/integration/audit-verification-checkpoints.integration.spec.js` checks the database behavior against a migrated scratch database.

## 068 — reporting and billing lookup indexes

`068.performance_indexes.sql` adds six account-scoped indexes for tracker attempt dates, suggestion update dates, audit record history and transaction lookup, latest parent invoices, and unbilled customer transactions. It uses plain `CREATE INDEX IF NOT EXISTS` inside the migration runner's transaction. The builds take ordinary index-build write locks on the affected tables until commit.


## 069 — analytics audit cutoff and transaction lookups

`069.analytics_audit_cutoff.sql` adds indexes for historical report cutoffs, marked retainer payments, unbilled retainer draws, transaction paging, and suggested-customer lookups on tracker entries and AI suggestions.
