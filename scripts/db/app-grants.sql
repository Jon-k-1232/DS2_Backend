-- Shared with owner-run test resets, which drop schemas and their ACLs.
\set ON_ERROR_STOP on
SET LOCAL search_path = pg_catalog;
SELECT current_database() AS db_name \gset
GRANT CONNECT ON DATABASE :"db_name" TO :"app_role";
GRANT USAGE ON SCHEMA public, billing_scope, billing_reads TO :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, billing_scope, billing_reads TO :"app_role";
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public, billing_scope, billing_reads TO :"app_role";
-- The snapshot also puts dblink in public. Preserve extension ACLs (notably
-- the restricted dblink_connect_u overloads) and grant every application function.
SELECT format('GRANT EXECUTE ON FUNCTION %s TO %I', p.oid::regprocedure, :'app_role')
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public','billing_scope','billing_reads') AND p.prokind <> 'p'
  AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
                  AND d.objid = p.oid AND d.deptype = 'e')
\gexec

-- Defaults belong to the role that will create the objects (current_user).
ALTER DEFAULT PRIVILEGES IN SCHEMA public, billing_scope, billing_reads
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public, billing_scope, billing_reads
    GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO :"app_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public, billing_scope, billing_reads
    GRANT EXECUTE ON FUNCTIONS TO :"app_role";

-- A per-role REVOKE cannot override PUBLIC. Fail the transaction if an
-- existing ACL would let the app create objects or bypass its DML boundary.
SELECT NOT (has_database_privilege(:'app_role', current_database(), 'CREATE,TEMP')
            OR has_parameter_privilege(:'app_role', 'session_replication_role', 'SET')
            OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                       WHERE n.nspname IN ('public','billing_scope','billing_reads')
                       AND p.proname = 'dblink_connect_u' AND has_function_privilege(:'app_role', p.oid, 'EXECUTE'))
            OR EXISTS (SELECT FROM pg_namespace
                       WHERE has_schema_privilege(:'app_role', oid, 'CREATE'))
            OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname IN ('public','billing_scope','billing_reads')
                       AND c.relkind IN ('r','p','v','m','f')
                       AND has_table_privilege(:'app_role', c.oid, 'TRUNCATE,REFERENCES,TRIGGER'))) AS restricted_acl
\gset
\if :restricted_acl
\else
    DO $$ BEGIN RAISE EXCEPTION 'Application role has extra privileges. Review database, schema, table, parameter and dblink ACLs (including PUBLIC)'; END $$;
\endif
