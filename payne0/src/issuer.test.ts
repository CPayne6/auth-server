import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { Pool } from 'pg';
import { PostgresAdapter } from './adapter.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate, Payne0Store } from './db/index.js';

const issuer = 'https://login.example.invalid';
const resource = 'https://first.example.invalid/api';
const redirect = 'https://first.example.invalid/callback';
const clientId = 'first';
const secret = () => randomBytes(32).toString('base64url');

async function config(dir: string) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...privateKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig', alg: 'RS256' };
  const jwksFile = join(dir, 'keys');
  const settings = join(dir, 'settings');
  await writeFile(jwksFile, JSON.stringify({ keys: [key] }), { mode: 0o600 });
  await writeFile(settings, JSON.stringify({ issuer, jwksFile, cookieKeys: [secret()] }), { mode: 0o600 });
  return loadConfig(settings);
}

test('private config and signing material are mandatory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'payne0-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(loadConfig(''));
  await config(dir);
  if (process.platform !== 'win32') {
    await chmod(join(dir, 'settings'), 0o644);
    await assert.rejects(loadConfig(join(dir, 'settings')));
    await chmod(join(dir, 'settings'), 0o600);
  }
  await writeFile(join(dir, 'keys'), '{"keys":[]}');
  await assert.rejects(loadConfig(join(dir, 'settings')));
});

const url = process.env.PAYNE0_ISSUER_TEST_DATABASE_URL;
test('private issuer, protected admin and one-time PKCE flow survive service restart', { skip: !url }, async t => {
  const endpoint = new URL(url!);
  assert.equal(endpoint.hostname, '127.0.0.1');
  assert.equal(endpoint.pathname, '/payne0_issuer_test');
  const dir = await mkdtemp(join(tmpdir(), 'payne0-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = await config(dir);
  const pool = new Pool({ connectionString: url });
  t.after(() => pool.end());
  assert.equal((await pool.query("SELECT to_regnamespace('payne0') AS installed")).rows[0].installed, null);
  await migrate(pool);
  const store = new Payne0Store(pool);
  const proof = secret();
  const owner = { subject: 'owner', expiresAt: Math.floor(Date.now() / 1000) + 180 };
  const start = async () => {
    const app = await createApp(settings, pool, async assertion => {
      if (assertion !== proof) throw Error('Denied');
      return owner;
    });
    await app.listen(0, '127.0.0.1');
    return app;
  };
  let app = await start();
  t.after(async () => { await app.close(); });
  const get = async (path: string, init: RequestInit = {}) => fetch((await app.getUrl()) + path, { ...init, redirect: 'manual' });
  const discovery = await (await get('/.well-known/openid-configuration')).json();
  assert.equal(discovery.issuer, issuer);
  assert.deepEqual(discovery.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(discovery.response_types_supported, ['code']);
  assert.deepEqual(discovery.grant_types_supported, ['authorization_code']);
  assert.equal(discovery.registration_endpoint, undefined);
  const publicKeys = await (await get('/jwks')).json();
  assert.equal(publicKeys.keys.length, 1);
  for (const field of ['d', 'p', 'q', 'dp', 'dq', 'qi']) assert.ok(!(field in publicKeys.keys[0]));
  const verify = createLocalJWKSet(publicKeys);
  const apps = '/admin/api/apps';
  const auth = { 'cf-access-jwt-assertion': proof };
  const headers = { ...auth, origin: issuer, 'content-type': 'application/json', 'x-payne0-request': 'dashboard' };
  const write = (path: string, data: unknown, method = 'POST', h = headers) =>
    get(path, { method, headers: h, body: JSON.stringify(data) });
  assert.equal((await get(apps)).status, 403);
  assert.equal((await get('/auth')).status, 403);
  assert.equal((await get('/admin/', { headers: { 'cf-access-jwt-assertion': 'bad' } })).status, 403);
  const input = { name: 'First', clientId, redirectUris: [redirect], resource };
  assert.equal((await write(apps, input, 'POST', { ...headers, origin: 'https://other.example.invalid' })).status, 403);
  assert.equal((await write(apps, input, 'POST', { ...headers, 'x-payne0-request': '' })).status, 403);
  assert.equal((await write(apps, { ...input, clientSecret: 'forbidden' })).status, 400);
  const created = await write(apps, input);
  assert.equal(created.status, 201);
  const first = await created.json();
  assert.equal((await write(apps, input)).status, 409);
  assert.equal((await write(apps + '/' + first.id, { name: 'Updated' }, 'PATCH')).status, 200);
  assert.equal((await (await get(apps, { headers: auth })).json()).items[0].name, 'Updated');
  for (const invalid of ['http://api.invalid', resource + '?', resource + '#frag', 'urn:test', 'https://*.invalid']) {
    assert.equal((await write(apps, { ...input, resource: invalid })).status, 400);
  }
  const other = { ...input, clientId: 'second', resource: 'https://second.example.invalid/api' };
  assert.equal((await write(apps, { ...other, resource })).status, 409);
  assert.equal((await write(apps + '/' + first.id, { resource: other.resource }, 'PATCH')).status, 409);
  assert.equal((await write(apps + '/' + first.id, { clientId: other.clientId }, 'PATCH')).status, 409);
  const second = await write(apps, other);
  assert.equal(second.status, 201);
  await store.createPermission((await second.json()).id, { name: 'first.read' });
  const nested = apps + '/' + first.id;
  const read = await (await write(nested + '/permissions', { name: 'first.read' })).json();
  await write(nested + '/permissions', { name: 'first.write' });
  const role = await (await write(nested + '/roles', { name: 'reader', permissionIds: [read.id] })).json();
  assert.ok(role.id);
  await store.assignRole(first.id, role.id, { issuer, subject: owner.subject });

  const verifier = secret();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorize = async (extra: Record<string, string> = {}) => {
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, scope: 'openid first.read', resource,
      response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
      state: 'opaque-state', nonce: 'opaque-nonce', ...extra,
    });
    let path = '/auth?' + params;
    const cookies = new Map<string, string>();
    for (let i = 0; i < 8; i++) {
      const response = await get(path, { headers: { ...auth, cookie: [...cookies.values()].join('; ') } });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0];
        cookies.set(pair.split('=')[0], pair);
      }
      const location = response.headers.get('location');
      if (!location) {
        assert.ok(response.status >= 400);
        return null;
      }
      const target = new URL(location, issuer);
      if (target.origin !== issuer) {
        assert.equal(target.origin + target.pathname, redirect);
        const result = target.hash ? new URLSearchParams(target.hash.slice(1)) : target.searchParams;
        assert.equal(result.get('state'), 'opaque-state');
        assert.ok(!result.has('access_token'));
        return result.get('code');
      }
      path = target.pathname + target.search;
    }
    assert.fail('Too many redirects');
  };
  const exchange = (code: string, codeVerifier = verifier) => get('/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect,
      code, code_verifier: codeVerifier, resource,
    }),
  });
  const code = await authorize();
  assert.ok(code);
  await app.close();
  app = await start();
  const response = await exchange(code);
  assert.equal(response.status, 200);
  const tokens = await response.json();
  assert.equal(tokens.refresh_token, undefined);
  const access = await jwtVerify(tokens.access_token, verify, { issuer, audience: resource, algorithms: ['RS256'] });
  const identity = await jwtVerify(tokens.id_token, verify, { issuer, audience: clientId, algorithms: ['RS256'] });
  assert.equal(identity.payload.nonce, 'opaque-nonce');
  assert.equal(access.payload.scope, 'first.read');
  for (const { payload } of [identity, access]) {
    assert.equal(payload.sub, owner.subject);
    assert.ok(payload.exp && payload.exp <= owner.expiresAt);
  }
  assert.equal((await exchange(code)).status, 400);
  const wrongProof = await authorize();
  assert.ok(wrongProof);
  assert.equal((await exchange(wrongProof, secret())).status, 400);
  for (const bad of [
    { redirect_uri: redirect + '/extra' }, { resource: 'urn:other' }, { scope: 'openid first.write' },
    { scope: 'openid unknown' }, { code_challenge_method: 'plain' }, { code_challenge: '' },
    { client_id: other.clientId, resource: other.resource }, { resource: other.resource },
    { response_type: 'token' }, { client_id: 'absent' },
  ] as Record<string, string>[]) assert.equal(await authorize(bad), null);

  const revoked = await authorize();
  assert.ok(revoked);
  await store.revokeRole(first.id, role.id, { issuer, subject: owner.subject });
  assert.equal((await exchange(revoked)).status, 400);
  assert.equal(await authorize(), null);
  const loginOnly = await authorize({ scope: 'openid' });
  assert.ok(loginOnly);
  assert.equal((await exchange(loginOnly)).status, 200);
  const adapter = new PostgresAdapter('AuthorizationCode', pool, store);
  await adapter.upsert('race', {}, 60);
  const results = await Promise.allSettled([adapter.consume('race'), adapter.consume('race')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await pool.query("UPDATE payne0.oidc_artifacts SET expires_at=now() WHERE id='race'");
  assert.equal(await adapter.find('race'), undefined);
  await assert.rejects(adapter.consume('race'));
});
