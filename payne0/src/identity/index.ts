import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface VerifiedOwner {
  subject: string;
  /** Latest allowed expiration as Unix epoch seconds. */
  expiresAt: number;
}

export type OwnerVerifier = (assertion: string) => Promise<VerifiedOwner>;

const unauthorized = 'Owner identity is not authorized';
const maxAssertionLength = 16_384;
const maxSessionAge = 300;
const compactJws = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function createOwnerVerifier(env: NodeJS.ProcessEnv): OwnerVerifier {
  const {
    PAYNE0_CF_ACCESS_TEAM: team,
    PAYNE0_CF_ACCESS_AUD: audience,
    PAYNE0_OWNER_EMAIL: owner,
  } = env;
  if (!team || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team) ||
      !audience || !/^[A-Za-z0-9._-]{1,512}$/.test(audience) ||
      !owner || owner.length > 254 || !/^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+$/u.test(owner)) {
    throw new Error('Owner identity is not configured');
  }

  const issuer = 'https://'+team+'.cloudflareaccess.com';
  const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 5000 });
  return async assertion => {
    try {
      if (typeof assertion !== 'string' || assertion.length > maxAssertionLength || !compactJws.test(assertion)) {
        throw new Error(unauthorized);
      }
      const { payload } = await jwtVerify(assertion, keys, {
        issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'email'],
      });
      const now = Math.floor(Date.now() / 1000);
      const { exp, sub } = payload;
      if (payload.email !== owner || typeof sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(sub) ||
          typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= now) {
        throw new Error(unauthorized);
      }
      return {
        subject: createHash('sha256').update(JSON.stringify([issuer, sub])).digest('base64url'),
        expiresAt: Math.min(exp, now + maxSessionAge),
      };
    } catch {
      throw new Error(unauthorized);
    }
  };
}
