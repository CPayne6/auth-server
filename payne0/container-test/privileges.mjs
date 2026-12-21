import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.PAYNE0_DATABASE_URL });
try {
  const { rows: [row] } = await pool.query(`
    SELECT current_user = 'payne0_runtime' AS runtime_role,
      NOT has_database_privilege(current_user, current_database(), 'CREATE') AS no_database_ddl,
      NOT has_schema_privilege(current_user, 'payne0', 'CREATE') AS no_schema_ddl,
      NOT has_table_privilege(current_user, 'payne0.schema_migrations', 'INSERT,UPDATE,DELETE') AS no_migration_writes,
      NOT has_table_privilege(current_user, 'payne0.role_assignments', 'INSERT,UPDATE,DELETE') AS no_assignment_writes,
      NOT pg_has_role(current_user, 'payne0_migrate', 'MEMBER') AS no_migration_role,
      has_table_privilege(current_user, 'payne0.apps', 'INSERT') AS can_register,
      has_table_privilege(current_user, 'payne0.oidc_artifacts', 'INSERT') AS can_store_sessions
  `);
  if (process.getuid() !== 1000 || Object.hasOwn(process.env, 'PAYNE0_MIGRATION_URL') ||
      !Object.values(row).every(Boolean)) throw Error();
  console.log('PASS: Non-root Payne0 with a restricted database role and no migration credential');
} catch {
  console.error('FAIL: Payne0 runtime privileges');
  process.exitCode = 1;
} finally {
  await pool.end();
}
