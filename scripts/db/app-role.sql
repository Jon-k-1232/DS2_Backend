-- Run with psql -X as the migration owner, after applying migrations.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;

-- Compare the full input before PostgreSQL can truncate a quoted identifier.
SELECT octet_length(:'app_role') BETWEEN 1 AND current_setting('max_identifier_length')::int
       AND :'app_role' <> current_user AND :'app_role' <> session_user AS valid_name,
       EXISTS (SELECT FROM pg_roles WHERE rolname = :'app_role') AS role_exists
\gset
\if :valid_name
\else
    DO $$ BEGIN RAISE EXCEPTION 'Choose a distinct application role with a valid identifier length'; END $$;
\endif
\if :role_exists
    -- Never rotate an owner, an elevated role, or a member of another role.
    SELECT NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
                OR EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
                OR EXISTS (SELECT FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
                           AND refobjid = r.oid AND deptype = 'o')) AS safe_role
    FROM pg_roles r WHERE rolname = :'app_role'
    \gset
    \if :safe_role
    \else
        DO $$ BEGIN RAISE EXCEPTION 'Existing application role has elevated privileges, memberships or ownership'; END $$;
    \endif
\else
    CREATE ROLE :"app_role" LOGIN;
\endif
ALTER ROLE :"app_role" LOGIN PASSWORD :'app_password';

\ir app-grants.sql
COMMIT;
