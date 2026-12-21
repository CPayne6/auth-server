import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createOwnerVerifier } from './index.js';

const env = {
  PAYNE0_CF_ACCESS_TEAM: 'company-test',
  PAYNE0_CF_ACCESS_AUD: 'owner-app-audience',
  PAYNE0_OWNER_EMAIL: 'owner@example.invalid',
};
const issuer = 'https://company-test.cloudflareaccess.com';
const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable:true });
const wrong = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid:'fixture-key', alg:'RS256', use:'sig' };
const now = () => Math.floor(Date.now()/1000);
const unauthorized = { name:'Error', message:'Owner identity is not authorized' };

function mockKeys(t: TestContext, issuers = [issuer]) {
  const visited: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const target = String(url);
    visited.push(target);
    if (!issuers.some(value => target === value+'/cdn-cgi/access/certs')) throw Error('Unexpected JWKS endpoint');
    return Response.json({ keys:[jwk] });
  });
  return visited;
}

function claims(extra: Record<string, unknown> = {}) {
  return { iss:issuer, aud:env.PAYNE0_CF_ACCESS_AUD, sub:'cloudflare-owner-id', email:env.PAYNE0_OWNER_EMAIL, exp:now()+600, ...extra };
}
async function assertion(extra: Record<string, unknown> = {}, key = privateKey) {
  return new SignJWT(claims(extra)).setProtectedHeader({alg:'RS256', kid:jwk.kid}).sign(key);
}

test('requires valid Access configuration before serving authentication', () => {
  for (const settings of [
    {}, {...env, PAYNE0_CF_ACCESS_TEAM:'https://malicious.invalid'},
    {...env, PAYNE0_CF_ACCESS_TEAM:'-invalid'}, {...env, PAYNE0_CF_ACCESS_AUD:'audience with spaces'},
    {...env, PAYNE0_CF_ACCESS_AUD:''}, {...env, PAYNE0_OWNER_EMAIL:'invalid'},
    {...env, PAYNE0_OWNER_EMAIL:'owner@example.invalid,another@example.invalid'},
  ]) assert.throws(() => createOwnerVerifier(settings), {message:'Owner identity is not configured'});
});

test('uses the configured JWKS and bounds the same issuer-bound owner over assertion renewal', async t => {
  const otherIssuer = 'https://another-test.cloudflareaccess.com';
  const visited = mockKeys(t, [issuer, otherIssuer]);
  const verify = createOwnerVerifier(env);
  const before = now();
  const owner = await verify(await assertion({ aud:['unrelated-audience', env.PAYNE0_CF_ACCESS_AUD] }));
  assert.match(owner.subject, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(owner.subject, 'cloudflare-owner-id');
  assert.ok(owner.expiresAt >= before + 300 && owner.expiresAt <= now() + 300);
  const upstreamExpiry = now()+45;
  const renewed = await verify(await assertion({ exp:upstreamExpiry, jti:'new-assertion' }));
  assert.equal(renewed.subject, owner.subject);
  assert.equal(renewed.expiresAt, upstreamExpiry);
  assert.notEqual((await verify(await assertion({ sub:'another-cloudflare-id' }))).subject, owner.subject);

  const other = createOwnerVerifier({ ...env, PAYNE0_CF_ACCESS_TEAM:'another-test' });
  assert.notEqual((await other(await assertion({ iss:otherIssuer }))).subject, owner.subject);
  assert.deepEqual(visited, [issuer+'/cdn-cgi/access/certs', otherIssuer+'/cdn-cgi/access/certs']);
});

test('rejects unsigned, wrong-key, wrong-algorithm and unauthorized assertions generically', async t => {
  mockKeys(t);
  const verify = createOwnerVerifier(env);
  const valid = await assertion();
  const hmac = await new SignJWT(claims()).setProtectedHeader({alg:'HS256'}).sign(new Uint8Array(32));
  const token = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const input of [
    '', valid+' '+valid, 'a'.repeat(16_385), token({alg:'none'})+'.'+token(claims())+'.', hmac,
    await assertion({}, wrong.privateKey),
    await assertion({ iss:'https://attacker.invalid' }),
    await assertion({ aud:['other-application'] }),
    await assertion({ exp:now()-1 }), await assertion({ exp:undefined }),
    await assertion({ nbf:now()+60 }),
    await assertion({ sub:'' }), await assertion({ sub:undefined }),
    await assertion({ sub:'owner\nsubject' }),
    await assertion({ email:'other@example.invalid' }), await assertion({ email:undefined }),
  ]) await assert.rejects(verify(input), unauthorized);
});

test('a JWKS failure exposes no upstream response or details', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('private upstream error details'); });
  await assert.rejects(createOwnerVerifier(env)(await assertion()), unauthorized);
});
