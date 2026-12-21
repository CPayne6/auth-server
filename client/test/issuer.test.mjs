import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { decodeJwt } from 'jose';
import { createPayne0Client } from '../dist/index.js';

const issuer = 'https://login.example.invalid';
const session = randomBytes(32).toString('base64url');
const otherSession = randomBytes(32).toString('base64url');
const proof = randomBytes(32).toString('base64url');
const rejection = { name: 'Payne0Error', code: 'login', message: 'Payne0 login failed' };
const tokenRejection = { name: 'Payne0Error', code: 'token' };

function appConfig(clientId) {
  return {
    issuer, clientId, audience: `https://${clientId}.example.invalid/api`,
    redirectUri: `https://${clientId}.example.invalid/callback`,
  };
}

const database = process.env.PAYNE0_CLIENT_TEST_DATABASE_URL;
test('SDK exchanges authorizations across two app registrations in the actual Payne0 issuer', { skip: !database }, async t => {
  const db = new URL(database);
  assert.equal(db.hostname, '127.0.0.1');
  assert.equal(db.pathname, '/payne0_client_test');
  const serviceRequire = createRequire(new URL('../../payne0/package.json', import.meta.url));
  const { Pool } = serviceRequire('pg');
  const { createApp } = await import('../../payne0/dist/app.js');
  const { migrate, Payne0Store } = await import('../../payne0/dist/db/index.js');
  const pool = new Pool({ connectionString: database });
  t.after(() => pool.end());
  assert.equal((await pool.query("SELECT to_regnamespace('payne0') AS installed")).rows[0].installed, null);
  await migrate(pool);
  const store = new Payne0Store(pool);
  const owner = { subject: 'fixture-owner', expiresAt: Math.floor(Date.now() / 1000) + 180 };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...privateKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig', alg: 'RS256' };
  const app = await createApp({ issuer, cookieKeys: [proof], jwks: { keys: [key] } }, pool, async assertion => {
    if (assertion !== proof) throw new Error('Denied');
    return owner;
  });
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const local = await app.getUrl();
  const entries = new Map();
  const transactions = {
    async put(id, entry) {
      assert.ok(!entries.has(id));
      entries.set(id, entry);
    },
    async take(id) {
      const entry = entries.get(id);
      entries.delete(id);
      return entry;
    },
  };

  async function register(clientId) {
    const settings = appConfig(clientId);
    const row = await store.createApp({
      clientId, name: clientId, redirectUris: [settings.redirectUri], resource: settings.audience,
    });
    const permission = await store.createPermission(row.id, { name: 'app.read' });
    const role = await store.createRole(row.id, { name: 'Reader', permissionIds: [permission.id] });
    await store.assignRole(row.id, role.id, { issuer, subject: owner.subject });
    return settings;
  }
  const first = await register('first');
  const second = await register('second');
  const fetchReal = globalThis.fetch;
  let exchanges = 0;
  let corruptIdToken = false;
  let lastIdToken;
  globalThis.fetch = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    assert.equal(target.origin, issuer);
    if (target.pathname === '/token') exchanges++;
    const response = await fetchReal(local + target.pathname + target.search, init);
    if (target.pathname !== '/token' || !response.ok) return response;
    const body = await response.clone().json();
    lastIdToken = body.id_token;
    if (!corruptIdToken) return response;
    const parts = body.id_token.split('.');
    parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
    body.id_token = parts.join('.');
    return Response.json(body, { status: response.status });
  };
  t.after(() => { globalThis.fetch = fetchReal; });

  async function authorize(start, authorized = true) {
    let target = start;
    const cookies = new Map();
    for (let i = 0; i < 8; i++) {
      const response = await fetch(target, {
        headers: {
          'cf-access-jwt-assertion': authorized ? proof : 'wrong',
          cookie: [...cookies.values()].join('; '),
        },
        redirect: 'manual',
      });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0];
        cookies.set(pair.split('=')[0], pair);
      }
      const location = response.headers.get('location');
      if (!location) {
        assert.ok(response.status >= 400);
        return null;
      }
      target = new URL(location, issuer);
      if (target.origin !== issuer) return target;
    }
    assert.fail('Too many authorization redirects');
  }
  const firstClient = await createPayne0Client({ ...first, scopes: ['app.read'], transactions });
  const secondClient = await createPayne0Client({ ...second, scopes: ['app.read'], transactions });

  const start = await firstClient.begin(session);
  assert.equal(start.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(start.searchParams.get('nonce'));
  const firstCallback = await authorize(start);
  assert.ok(firstCallback?.searchParams.has('code'));
  await assert.rejects(firstClient.complete(otherSession, firstCallback), rejection);
  const wrongPath = new URL(firstCallback);
  wrongPath.pathname += '/wrong';
  await assert.rejects(firstClient.complete(session, wrongPath), rejection);
  const wrongOrigin = new URL(firstCallback);
  wrongOrigin.hostname = 'wrong.example.invalid';
  await assert.rejects(firstClient.complete(session, wrongOrigin), rejection);
  const transplanted = new URL(second.redirectUri);
  transplanted.search = firstCallback.search;
  await assert.rejects(secondClient.complete(session, transplanted), rejection);
  assert.equal(exchanges, 0);
  const concurrent = await Promise.allSettled([
    firstClient.complete(session, firstCallback),
    firstClient.complete(session, firstCallback),
  ]);
  assert.equal(exchanges, 1);
  const succeeded = concurrent.filter(result => result.status === 'fulfilled');
  assert.equal(succeeded.length, 1);
  const login = succeeded[0].value;
  assert.equal(login.subject, owner.subject);
  const access = await firstClient.verifyAccessToken(login.accessToken);
  const id = decodeJwt(lastIdToken);
  for (const expiry of [id.exp, access.expiresAt]) {
    assert.ok(expiry > Math.floor(Date.now() / 1000));
    assert.ok(expiry <= owner.expiresAt);
  }
  assert.equal(login.expiresAt, Math.min(id.exp, access.expiresAt));
  assert.deepEqual(login.scopes, ['app.read']);
  await assert.rejects(secondClient.verifyAccessToken(login.accessToken), tokenRejection);

  const secondCallback = await authorize(await secondClient.begin(session));
  const secondLogin = await secondClient.complete(session, secondCallback);
  assert.equal(secondLogin.subject, login.subject);
  assert.equal((await secondClient.verifyAccessToken(secondLogin.accessToken)).subject, owner.subject);
  await assert.rejects(firstClient.verifyAccessToken(secondLogin.accessToken), tokenRejection);
  const parts = secondLogin.accessToken.split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  await assert.rejects(secondClient.verifyAccessToken(parts.join('.')), tokenRejection);

  const expired = await firstClient.begin(session);
  const expiredCallback = await authorize(expired);
  for (const transaction of entries.values()) transaction.expiresAt = 1;
  await assert.rejects(firstClient.complete(session, expiredCallback), rejection);
  await assert.rejects(firstClient.complete(session, expiredCallback), rejection);
  assert.equal(exchanges, 2);

  const denied = await firstClient.begin(session);
  assert.equal(await authorize(denied, false), null);
  const errorCallback = new URL(first.redirectUri);
  errorCallback.searchParams.set('state', denied.searchParams.get('state'));
  errorCallback.searchParams.set('error', 'access_denied');
  errorCallback.searchParams.set('error_description', 'private upstream details');
  await assert.rejects(firstClient.complete(session, errorCallback), rejection);
  assert.equal(entries.size, 0);
  assert.equal(exchanges, 2);

  const loginOnly = await createPayne0Client({ ...first, scopes: [], transactions });
  const loginOnlyCallback = await authorize(await loginOnly.begin(session));
  const loginWithoutScope = await loginOnly.complete(session, loginOnlyCallback);
  assert.equal(loginWithoutScope.subject, owner.subject);
  assert.deepEqual((await loginOnly.verifyAccessToken(loginWithoutScope.accessToken)).scopes, []);
  await assert.rejects(firstClient.verifyAccessToken(loginWithoutScope.accessToken), tokenRejection);

  const wrongNonce = await authorize(await firstClient.begin(session));
  for (const transaction of entries.values()) transaction.nonce = randomBytes(32).toString('base64url');
  await assert.rejects(firstClient.complete(session, wrongNonce), rejection);
  const wrongVerifier = await authorize(await firstClient.begin(session));
  for (const transaction of entries.values()) transaction.verifier = randomBytes(32).toString('base64url');
  await assert.rejects(firstClient.complete(session, wrongVerifier), rejection);
  const invalidSignature = await authorize(await firstClient.begin(session));
  corruptIdToken = true;
  await assert.rejects(firstClient.complete(session, invalidSignature), rejection);
  assert.equal(entries.size, 0);
});

test('configuration rejects plaintext issuer and callbacks with fragments before discovery', async () => {
  const base = { ...appConfig('first'), scopes: [], transactions: {} };
  await assert.rejects(createPayne0Client({ ...base, issuer: 'http://localhost' }), { code: 'configuration' });
  await assert.rejects(createPayne0Client({ ...base, redirectUri: base.redirectUri + '#x' }), { code: 'configuration' });
});
