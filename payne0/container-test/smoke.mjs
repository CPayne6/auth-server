import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const base = 'http://127.0.0.1:3213';
const issuer = 'https://payne0.example.invalid';
const fixture = process.argv[2];
const readJson = async name => JSON.parse(await readFile(join(fixture, name), 'utf8'));
const assertions = await readJson('assertions.json');

function require(condition, message) {
  if (!condition) throw new Error(message);
}

async function get(path, status, assertion) {
  const response = await fetch(base + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: assertion ? { 'cf-access-jwt-assertion': assertion } : {},
  });
  require(response.status === status, 'Unexpected HTTP result');
  return response;
}

async function check() {
  const discovery = await (await get('/.well-known/openid-configuration', 200)).json();
  require(discovery.issuer === issuer && discovery.jwks_uri === issuer + '/jwks', 'Unexpected issuer metadata');
  require(discovery.code_challenge_methods_supported?.join(',') === 'S256', 'Unexpected PKCE metadata');
  const expected = await readJson('public-signing.json');
  const { keys } = await (await get('/jwks', 200)).json();
  const publicFields = new Set(['kty', 'kid', 'use', 'alg', 'n', 'e']);
  require(Array.isArray(keys) && keys.length === 1 &&
    Object.keys(keys[0]).every(field => publicFields.has(field)) &&
    Object.entries(expected).every(([field, value]) => keys[0][field] === value), 'JWKS did not contain only the expected public key');
  console.log('PASS: Public discovery, S256 and public-only signing JWKS');

  const directory = new URL('../dashboard/', import.meta.url);
  for (const [path, file] of [
    ['/admin/', 'index.html'],
    ['/admin/dashboard.css', 'dashboard.css'],
    ['/admin/dashboard.js', 'dashboard.js'],
  ]) {
    await (await get(path, 403)).text();
    await (await get(path, 403, assertions.other)).text();
    const response = await get(path, 200, assertions.owner);
    const source = await readFile(new URL(file, directory));
    require(Buffer.from(await response.arrayBuffer()).equals(source), 'Installed dashboard asset did not match source');
  }
  await (await get('/admin/api/apps', 403)).text();
  await (await get('/admin/api/apps', 403, assertions.other)).text();
  const before = await (await get('/admin/api/apps', 200, assertions.owner)).json();
  require(Array.isArray(before.items) && before.items.length === 0, 'Expected an empty registry');
  for (const name of ['alpha', 'beta']) {
    const response = await fetch(base + '/admin/api/apps', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: {
        Origin: issuer, 'Content-Type': 'application/json',
        'X-Payne0-Request': 'dashboard', 'CF-Access-JWT-Assertion': assertions.owner,
      },
      body: JSON.stringify({
        name, clientId: name,
        redirectUris: [`https://${name}.example.invalid/callback`],
        resource: `https://${name}.example.invalid/api`,
      }),
    });
    require(response.status === 201, 'Owner could not register a fixture app');
    await response.json();
  }
  const { items } = await (await get('/admin/api/apps', 200, assertions.owner)).json();
  require(items.length === 2 && new Set(items.map(app => app.resource)).size === 2, 'Expected distinct registered audiences');
  console.log('PASS: Owner-only installed dashboard and two app registrations');
}

check().catch(() => {
  console.error('FAIL: Payne0 public protocol or owner-only dashboard smoke check');
  process.exitCode = 1;
});
