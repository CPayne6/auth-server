import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { transaction } from './transaction.js';

const migrations = ['0001_registry.sql', '0002_oidc.sql'] as const;

/** Run with the migration role. The application store does not require DDL privileges. */
export async function migrate(pool: Pool): Promise<void> {
  const scripts = await Promise.all(migrations.map(async name => {
    const sql = await readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8');
    const normalized = sql.replaceAll('\r\n', '\n');
    return { name, sql: normalized, digest: createHash('sha256').update(normalized).digest('hex') };
  }));
  await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('payne0.schema_migrations'))");
    await client.query('CREATE SCHEMA IF NOT EXISTS payne0');
    await client.query('REVOKE ALL ON SCHEMA payne0 FROM PUBLIC');
    await client.query(`CREATE TABLE IF NOT EXISTS payne0.schema_migrations (
      name text PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{name:string; digest:string}>('SELECT name, digest FROM payne0.schema_migrations');
    const versions = new Map(applied.rows.map(row => [row.name, row.digest]));
    for (const [name, digest] of versions) {
      if (scripts.find(script => script.name === name)?.digest !== digest) {
        throw Error('Payne0 migration state does not match this release');
      }
    }
    for (const script of scripts) {
      if (versions.has(script.name)) continue;
      await client.query(script.sql);
      await client.query('INSERT INTO payne0.schema_migrations (name,digest) VALUES ($1,$2)', [script.name, script.digest]);
    }
  });
}
