# Database roles

The migration owner creates and owns the DS2 objects. The Express server and scheduled jobs use a dedicated PostgreSQL login. Set the service's `DATABASE_USER` and `DATABASE_PASSWORD` to that login. Supply the owner credentials separately to migrations, restores and test setup. Both the server and the time tracker reminders use the runtime database configuration. See `src/server.js:11`, `src/utils/db.js:34` and `src/automations/automationScripts/timeTrackerReminders.js:4`.

| Scope | Runtime grants |
| --- | --- |
| Current database | CONNECT |
| Schemas `public`, `billing_scope`, `billing_reads` | USAGE |
| Tables and views in those schemas | SELECT, INSERT, UPDATE, DELETE |
| Sequences in those schemas | USAGE, SELECT, UPDATE |
| DS2 functions in those schemas | EXECUTE |

## Create or rotate the login

1. Connect to the migrated target database as the role that will create future migration objects. It needs authority to grant the database and object privileges, create a login, and administer that login for rotation. Use a dedicated name with no existing grants, memberships or owned objects.
2. Check ambient privileges first. PostgreSQL normally grants TEMPORARY on a database to PUBLIC. Older installations can also grant CREATE on the public schema to PUBLIC. A role-specific revoke cannot override these grants. Have the database owner identify existing users that need these privileges, grant those users access explicitly, then narrow the PUBLIC ACL. For example, in psql on the target database:

   ```sql
   SELECT current_database() AS db_name \gset
   REVOKE TEMPORARY ON DATABASE :"db_name" FROM PUBLIC;
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
   ```

3. From the repository root, select the owner connection and supply the password through the orchestrator's secret handling. With `APP_PASSWORD` already in the process environment, psql 16 can load the variable without putting its value in process arguments or shell history.

   ```sh
   psql -X -v app_role=ds2_app -c '\getenv app_password APP_PASSWORD' -f scripts/db/app-role.sql
   ```

4. On rotation, use the same role name and the new password. The script applies the password and grants in one transaction. Update the runtime secret and recycle the application pools so new connections authenticate with it. Existing PostgreSQL sessions survive a password change.

The script also accepts both psql variables for a managed noninteractive run:

```sh
psql -X -v app_role="$APP_ROLE" -v app_password="$APP_PASSWORD" -f scripts/db/app-role.sql
```

Object defaults belong to the **creating role** in each named schema. If the migration login uses another effective role or a migration introduces a new schema, apply the corresponding defaults and existing-object grants as that creator. Dropping a schema removes its grants and schema-specific defaults. Provision each database separately. PostgreSQL role passwords are cluster-wide.

## Switching production to the application login

1. Keep `use_app_db_login=false` for the first Terraform Cloud plan. With owner approval, apply it to create `ds2-prod-app-db-credentials` and grant the ECS execution role access. Tasks continue using the shared RDS login.
2. Provision the application login and grants as described above. Have the orchestrator supply its credentials as JSON with the shape `{"username":"…","password":"…"}` on standard input to this CLI command. Terraform manages only the secret metadata.

   ```sh
   aws secretsmanager put-secret-value --region us-west-2 \
     --secret-id ds2-prod-app-db-credentials --secret-string file:///dev/stdin
   ```

3. Set the Terraform Cloud workspace variable `use_app_db_login=true` and plan again. Check that both database secret references switch to the application secret in the new task definition. Get owner approval and apply.
4. Wait for the ECS backend service to stabilize on the new revision. Exercise a database-backed request and confirm the backend connection appears under the application username in `pg_stat_activity`.
5. To roll back, set `use_app_db_login=false`, review the plan and apply with owner approval. Repeat the service and database checks using the shared login as the expected username.

## Runtime privilege findings

- Scoped reads use `billing_reads, billing_scope, public`. Locking reads use `billing_scope, public`, and writes use `public`. The two extra schemas contain migration-created views. See `src/utils/auditContext.js:26`, `migrations/028.billing_entities.sql:151` and `migrations/049.separate_batched_reads_from_locking_views.sql:4`.
- The app sets transaction-local `search_path`, `app.*` and `ds2.*` settings, uses savepoints and repeatable-read transactions, and takes row and advisory transaction locks. These use ordinary PostgreSQL permissions and the table grants above. Advisory lock callers include audit capture, audit verification checkpoints (`pg_try_advisory_xact_lock(260064, account)`, `migrations/064.audit_verification_checkpoints.sql`), storage slug allocation, billing entity changes, bulk review, integrity checks and tracker uploads. See `src/utils/auditContext.js:19`, `src/utils/ledgerAction.js:17`, `src/utils/storageSlug.js:109`, `src/endpoints/billingEntities/entities-service.js:18`, `src/endpoints/billingReview/bulk-review.js:56`, `src/endpoints/accountAudit/integrity/integrity-flags.js:18` and `src/endpoints/timeTracking/trackerDuplicates.js:231`.
- Identity defaults and explicit `nextval(pg_get_serial_sequence(...))` use sequence privileges. The latter looks up normal catalog metadata. See `src/endpoints/account/account-service.js:46` and `src/endpoints/corrections/corrections-service.js:53`.
- The sole SECURITY DEFINER function found is the trigger function `ds2_capture_audit`. It fixes its search path to `public, pg_temp`, takes an advisory lock and writes the event and chain head as its owner. Keep CREATE on public limited to trusted migration roles. The app's direct table grants still pass through the immutability and internal-write triggers. See `migrations/026.audit_ledger.sql:93–142` and `migrations/026.audit_ledger.sql:186–200`.
- The snapshot installs the `dblink` extension in public. No DS2 runtime caller was found. A blanket function grant would expose its normally restricted `dblink_connect_u` overloads. The script enumerates application functions, preserves extension ACLs and checks effective access to those overloads. Install or upgrade extensions as a separate extension owner, or in a separate schema, so DS2 default grants do not attach to newly created extension functions. See `migrations/schema-snapshot-2026-09-22.sql:26`.
- No runtime SET ROLE, session authorization change, `session_replication_role`, DDL, TRUNCATE, temp table creation, PostgreSQL LISTEN/NOTIFY or privileged catalog read was found. Owner work includes migration 019's table locks and temporary tables, migration 051's trigger disable/enable, and catalog inspection during migrations (`pg_constraint`, `pg_attribute`, `to_regclass`, `pg_get_functiondef` and `information_schema.columns`). Scenario resets create the scratch database if needed and rebuild schemas. Fixture cleanup can change `session_replication_role`. See `migrations/019.ledger_data_normalization.sql:78`, `migrations/051.timesheet_uploaded_duration.sql:28`, `migrations/022.restore_suggestion_customer_columns.sql:12`, `migrations/026.audit_ledger.sql:179`, `migrations/044.recurring_attribution_materialization.sql:5`, `migrations/049.separate_batched_reads_from_locking_views.sql:13`, `scripts/scenarios/reset.js:16` and `test/integration/_sent-fixture.js:8`.

## Run integration suites with the application login

Keep the existing local sandbox configuration and owner login for each suite. Provision a dedicated local test role with the script above in each database used by the selected suites (normally `ds2_local`, `ds2_clean` and `ds2_scenarios*`). Prepare the migrated databases and their PUBLIC ACLs before the role run. Scenario and clean-room resets reapply the app grants after rebuilding the schema. If another migration test rebuilds the database, provision its grants again before the next HTTP run.

Export **both** `DS2_TEST_APP_DB_USER` and `DS2_TEST_APP_DB_PASSWORD` in the orchestrator environment. The HTTP app uses a separate Knex pool and checks its session user, effective role and database on first use. Fixture writes, resets, assertions and cleanup use the owner pool. Unset both variables to use the original single-pool behavior.

```sh
# Scenario and path-matrix files, then the dedicated clean-room suite
npm run test:scenarios
npm run test:cleanroom

# Ordinary suites run serially, one process per file. The commands above cover the three excluded groups.
for spec in test/integration/*.integration.spec.js test/endpoints/*/*.integration.spec.js; do
  case "${spec##*/}" in scenario-*|path-matrix-*|clean-room-regression.*) continue ;; esac
  DS2_ENV_FILE=.env.local npm test -- "$spec" --exit --timeout 180000 || exit 1
done

# Script suite (includes owner-run database and migration tests)
npm test -- test/scripts
```

The checked-in scratch snapshot uses the PostgreSQL 17 setting `transaction_timeout`. A stock PostgreSQL 16 scratch restore with ON_ERROR_STOP will stop at that line before exercising the app. Record the server version with the suite results when validating RDS 16 compatibility. See `migrations/schema-snapshot-2026-09-22.sql:13`.

## AUDIT RECORDS RETENTION

Retain audit ledger rows and the account history they record for **at least seven years**. No application route, scheduled job or maintenance purge was found that deletes rows from `audit_events`, `audit_chain_heads`, `audit_records`, `audit_actions` or `audit_policy`. Migration 026 captures account and customer changes, rejects evidence updates and deletes, guards direct chain writes and rejects truncation. The history reader can recover a deleted customer's identity from their recorded delete event. The two-hour audit-job timer evicts in-memory status only. See `migrations/026.audit_ledger.sql:168–198`, `src/endpoints/auditRecord/audit-record-service.js:92` and `src/endpoints/accountAudit/account-audit-router.js:130–134`.

Saved reconciliation reports in `account_audits` have a separate retention gap. No direct purge was found, but deleting their parent account or customer cascades to these rows. The customer delete route checks related business data and can hard-delete a customer whose only related data is a reconciliation report. If these reports must also survive seven years, replace the cascading foreign keys with a retention-preserving deletion policy before claiming that coverage. See `migrations/013.create_account_audits.sql:3–4` and `src/endpoints/customer/customer-router.js:329–337`.
