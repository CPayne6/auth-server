import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { createApp } from './dist/app.js';
import { loadConfig } from './dist/config.js';
import { migrate } from './dist/db/index.js';
import { createOwnerVerifier } from './dist/identity/index.js';

function connectionString(name) {
  const value = process.env[name];
  if (!value || !/^postgres(ql)?:\/\//.test(value)) throw new Error('Missing database connection');
  return value;
}

async function applyMigrations() {
  const pool = new pg.Pool({ connectionString: connectionString('PAYNE0_MIGRATION_URL') });
  try { await migrate(pool); } finally { await pool.end(); }
  console.log('Payne0 schema migrations are current');
}

async function verifyMigrations(pool) {
  const directory = new URL('./migrations/', import.meta.url);
  const files = (await readdir(directory)).filter(name => /^\d{4}_\w+\.sql$/.test(name));
  const expected = new Map(await Promise.all(files.map(async name => {
    const sql = await readFile(new URL(name, directory), 'utf8');
    return [name, createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex')];
  })));
  const { rows } = await pool.query('SELECT name, digest FROM payne0.schema_migrations');
  if (!expected.size || rows.length !== expected.size ||
      rows.some(({ name, digest }) => expected.get(name) !== digest)) {
    throw new Error('Migration state does not match the image');
  }
}

async function serve() {
  const env = process.env;
  if ('PAYNE0_MIGRATION_URL' in env) throw new Error('Migration credential is not allowed in the runtime container');
  const port = Number(env.PAYNE0_PORT ?? 3213);
  const host = env.PAYNE0_HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !['127.0.0.1', '0.0.0.0'].includes(host)) {
    throw new Error('Invalid listener');
  }
  const config = await loadConfig(env.PAYNE0_CONFIG_FILE ?? '');
  const verify = createOwnerVerifier(env);
  const pool = new pg.Pool({ connectionString: connectionString('PAYNE0_DATABASE_URL') });
  pool.on('error', () => console.error('Payne0 database connection lost'));
  let app;
  let prune;
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    clearInterval(prune);
    try { await app?.close(); } finally { await pool.end(); }
  }

  try {
    await verifyMigrations(pool);
    app = await createApp(config, pool, verify);
    await app.listen(port, host);
    prune = setInterval(() => {
      void pool.query('DELETE FROM payne0.oidc_artifacts WHERE expires_at <= now()')
        .catch(() => console.error('Payne0 expiration cleanup failed'));
    }, 60000);
    prune.unref();
    const shutdown = () => {
      void close().catch(() => {
        console.error('Payne0 shutdown failed');
        process.exitCode = 1;
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    await close();
    throw error;
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === 'migrate') await applyMigrations();
  else if (args.length === 0) await serve();
  else throw new Error('Unknown container command');
} catch {
  console.error('Payne0 container command failed. Check private settings, signing keys and database migration state.');
  process.exitCode = 1;
}
