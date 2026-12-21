import { createPrivateKey } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const https = z.string().refine(value => {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password && !value.includes('#') &&
    !value.includes('*') && (value === url.href || value === url.origin);
});
const unique = (values: string[]) => values.length === new Set(values).size;
const settings = z.strictObject({
  issuer: https.refine(value => URL.parse(value)?.origin === value),
  cookieKeys: z.array(z.string().min(32)).min(1).refine(unique),
  jwksFile: z.string().refine(isAbsolute),
});
const part = z.string().regex(/^[A-Za-z0-9_-]+$/);
const keys = z.strictObject({
  keys: z.array(z.strictObject({
    kid: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
    kty: z.literal('RSA'), use: z.literal('sig'), alg: z.literal('RS256'),
    n: part, e: part, d: part, p: part, q: part, dp: part, dq: part, qi: part,
  })).min(1).refine(items => unique(items.map(key => key.kid))),
});

async function privateJson(path: string) {
  if (!isAbsolute(path)) throw Error('Expected an absolute file path');
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 256 * 1024 || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw Error('Expected a private file');
    }
    return JSON.parse(await file.readFile('utf8')) as unknown;
  } finally {
    await file.close();
  }
}

export async function loadConfig(path: string) {
  try {
    const { jwksFile, ...config } = settings.parse(await privateJson(path));
    const jwks = keys.parse(await privateJson(jwksFile));
    for (const key of jwks.keys) {
      const imported = createPrivateKey({ key, format: 'jwk' });
      if ((imported.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw Error('Invalid signing key');
    }
    return { ...config, jwks };
  } catch {
    throw Error('Payne0 requires valid private configuration and signing keys');
  }
}
export type Config = Awaited<ReturnType<typeof loadConfig>>;
