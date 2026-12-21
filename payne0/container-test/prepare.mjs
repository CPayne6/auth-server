import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const directory = process.argv[2];
if (!directory || !isAbsolute(directory)) throw new Error('A disposable fixture directory is required');
const save = (name, contents) => writeFileSync(join(directory, name), contents, { mode: 0o600, flag: 'wx' });
const json = (name, value) => save(name, JSON.stringify(value));
const secret = () => randomBytes(24).toString('hex');
const issuer = 'https://payne0.example.invalid';
const accessIssuer = 'https://rehearsal.cloudflareaccess.com';
const audience = 'rehearsal-audience';
const owner = 'owner@example.invalid';

const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
const access = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signingFields = { kid: 'payne0-rehearsal', use: 'sig', alg: 'RS256' };
const accessFields = { kid: 'access-rehearsal', use: 'sig', alg: 'RS256' };
json('jwks.json', { keys: [{ ...signing.privateKey.export({ format: 'jwk' }), ...signingFields }] });
json('public-signing.json', { ...signing.publicKey.export({ format: 'jwk' }), ...signingFields });
json('public-access.json', { keys: [{ ...access.publicKey.export({ format: 'jwk' }), ...accessFields }] });
json('config.json', { issuer, jwksFile: '/run/payne0/jwks.json', cookieKeys: [secret()] });

const segment = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function assertion(email) {
  const content = segment({ alg: 'RS256', kid: accessFields.kid }) + '.' + segment({
    iss: accessIssuer, aud: audience, sub: email, email, exp: Math.floor(Date.now() / 1000) + 900,
  });
  return content + '.' + sign('RSA-SHA256', Buffer.from(content), access.privateKey).toString('base64url');
}
json('assertions.json', { owner: assertion(owner), other: assertion('other@example.invalid') });

const adminPassword = secret();
const migrationPassword = secret();
const runtimePassword = secret();
save('database-password', adminPassword + '\n');
save('provision.sql', `
CREATE ROLE payne0_migrate LOGIN PASSWORD '${migrationPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE payne0_runtime LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE ALL ON DATABASE payne0 FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE payne0 TO payne0_migrate;
GRANT CONNECT ON DATABASE payne0 TO payne0_runtime;
`);
save('grants.sql', `
GRANT USAGE ON SCHEMA payne0 TO payne0_runtime;
GRANT SELECT ON payne0.schema_migrations, payne0.role_assignments TO payne0_runtime;
GRANT SELECT, INSERT, UPDATE ON payne0.apps, payne0.permissions, payne0.roles TO payne0_runtime;
GRANT SELECT, INSERT, DELETE ON payne0.redirect_uris, payne0.role_permissions TO payne0_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON payne0.oidc_artifacts TO payne0_runtime;
`);
save('compose.env', [
  'PAYNE0_CONFIG_PATH=' + join(directory, 'config.json'),
  'PAYNE0_JWKS_PATH=' + join(directory, 'jwks.json'),
  'PAYNE0_TEST_DIR=' + directory,
  'PAYNE0_CF_ACCESS_TEAM=rehearsal',
  'PAYNE0_CF_ACCESS_AUD=' + audience,
  'PAYNE0_OWNER_EMAIL=' + owner,
  'PAYNE0_DATABASE_URL=postgres://payne0_runtime:' + runtimePassword + '@db:5432/payne0',
  'PAYNE0_MIGRATION_URL=postgres://payne0_migrate:' + migrationPassword + '@db:5432/payne0',
  '',
].join('\n'));
