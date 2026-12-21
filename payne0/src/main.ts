import { Pool } from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/index.js';
import { createOwnerVerifier } from './identity/index.js';

async function start() {
  const env = process.env;
  const connectionString = env.PAYNE0_DATABASE_URL;
  const port = Number(env.PAYNE0_PORT ?? 3213);
  const host = env.PAYNE0_HOST ?? '127.0.0.1';
  if (!connectionString || !/^postgres(ql)?:\/\//.test(connectionString) || !Number.isInteger(port) ||
      port < 1 || port > 65535 || !['127.0.0.1', '0.0.0.0'].includes(host)) throw Error();
  const config = await loadConfig(env.PAYNE0_CONFIG_FILE ?? '');
  const verify = createOwnerVerifier(env);
  const migrations = new Pool({ connectionString: env.PAYNE0_MIGRATION_URL ?? connectionString });
  try { await migrate(migrations); } finally { await migrations.end(); }
  const pool = new Pool({ connectionString });
  pool.on('error', () => console.error('Payne0 database connection lost'));
  try {
    const app = await createApp(config, pool, verify);
    await app.listen(port, host);
    const prune = setInterval(() => {
      void pool.query('DELETE FROM payne0.oidc_artifacts WHERE expires_at <= now()')
        .catch(() => console.error('Payne0 expiration cleanup failed'));
    }, 60000);
    prune.unref();
    const close = async () => {
      clearInterval(prune);
      await app.close();
      await pool.end();
    };
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
  } catch (error) {
    await pool.end();
    throw error;
  }
}

start().catch(() => {
  console.error('Payne0 failed to start. Check private settings, signing keys and PostgreSQL.');
  process.exitCode = 1;
});
