-- Run with psql -X -qAt -v ON_ERROR_STOP=1 -f scripts/export-postgres.sql.
-- Output contains customer records, password hashes and token hashes.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL row_security = off;

SELECT '{"format":"crm-postgres","version":1}';

SELECT format(
  'SELECT json_build_object(''collection'', %L, ''row'', row_to_json(source)) FROM public.%I AS source;',
  table_name, table_name
)
FROM unnest(ARRAY[
  'users', 'workspaces', 'workspace_members', 'refresh_tokens', 'email_tokens',
  'companies', 'contacts', 'deals', 'activities', 'audit_logs'
]) WITH ORDINALITY AS tables(table_name, position)
ORDER BY position
\gexec

SELECT '{"complete":true}';
COMMIT;
