import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import * as oidc from 'openid-client';

export interface LoginTransaction {
  verifier: string;
  nonce: string;
  expiresAt: number;
}

export interface TransactionStore {
  /** Store privately until expiresAt (Unix seconds). Fail if the key already exists. */
  put(key: string, transaction: LoginTransaction): Promise<void>;
  /** Atomically read and remove the entry, even when the exchange will fail. */
  take(key: string): Promise<LoginTransaction | undefined>;
}

export interface Payne0Options {
  issuer: string;
  clientId: string;
  redirectUri: string;
  audience: string;
  scopes: readonly string[];
  transactions: TransactionStore;
}

export interface AccessIdentity {
  subject: string;
  expiresAt: number;
  scopes: readonly string[];
}

export class Payne0Error extends Error {
  constructor(readonly code: 'configuration' | 'login' | 'token') {
    super(code === 'configuration' ? 'Invalid Payne0 configuration'
      : code === 'login' ? 'Payne0 login failed' : 'Invalid Payne0 access token');
    this.name = 'Payne0Error';
  }
}

const now = () => Math.floor(Date.now() / 1000);
const scopeName = /^[a-z][a-z0-9._:-]{0,79}$/;
const opaque = /^[A-Za-z0-9_-]{43}$/;

function validateEndpoint(issuer: URL, value: string | undefined): URL {
  const endpoint = new URL(value ?? '');
  if (endpoint.origin !== issuer.origin || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Payne0Error('configuration');
  }
  return endpoint;
}

export async function createPayne0Client(options: Payne0Options) {
  const { clientId, transactions, audience: resource } = options;
  let issuer: URL;
  let redirect: URL;
  let audience: URL;
  let config: oidc.Configuration;
  let jwks: ReturnType<typeof createRemoteJWKSet>;
  const requestedScopes = [...new Set(options.scopes)];
  try {
    issuer = new URL(options.issuer);
    redirect = new URL(options.redirectUri);
    audience = new URL(resource);
    const loopback = redirect.hostname === '127.0.0.1' || redirect.hostname === '[::1]';
    if (issuer.protocol !== 'https:' || issuer.origin !== options.issuer ||
        redirect.href !== options.redirectUri || redirect.username || redirect.password ||
        /[?#]/.test(options.redirectUri) ||
        (redirect.protocol !== 'https:' && !(loopback && redirect.protocol === 'http:')) ||
        audience.protocol !== 'https:' || audience.username || audience.password ||
        /[?#]/.test(resource) || resource.includes('*') ||
        !clientId || requestedScopes.some(scope => !scopeName.test(scope) || scope === 'offline_access')) {
      throw new Payne0Error('configuration');
    }
    config = await oidc.discovery(issuer, clientId, {
      token_endpoint_auth_method: 'none',
      id_token_signed_response_alg: 'RS256',
    }, oidc.None());
    const metadata = config.serverMetadata();
    validateEndpoint(issuer, metadata.authorization_endpoint);
    validateEndpoint(issuer, metadata.token_endpoint);
    jwks = createRemoteJWKSet(validateEndpoint(issuer, metadata.jwks_uri));
    if (metadata.issuer !== options.issuer || !metadata.code_challenge_methods_supported?.includes('S256')) {
      throw new Payne0Error('configuration');
    }
    oidc.enableNonRepudiationChecks(config);
  } catch {
    throw new Payne0Error('configuration');
  }

  function transactionKey(sessionBinding: string, state: string) {
    if (typeof sessionBinding !== 'string' || sessionBinding.length < 32 ||
        sessionBinding.length > 256 || !opaque.test(state)) throw new Payne0Error('login');
    return createHash('sha256').update(JSON.stringify([
      issuer.origin, clientId, redirect.href, resource, sessionBinding, state,
    ])).digest('base64url');
  }

  async function verifyAccessToken(token: string): Promise<AccessIdentity> {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: issuer.origin, audience: resource, typ: 'at+jwt', algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'client_id'],
      });
      if (payload.client_id !== clientId || payload.aud !== resource || !payload.sub || !payload.exp) {
        throw new Payne0Error('token');
      }
      const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [];
      if (requestedScopes.some(scope => scope !== 'openid' && !scopes.includes(scope))) {
        throw new Payne0Error('token');
      }
      return { subject: payload.sub, expiresAt: payload.exp, scopes };
    } catch {
      throw new Payne0Error('token');
    }
  }

  return {
    async begin(sessionBinding: string): Promise<URL> {
      try {
        const state = oidc.randomState();
        const verifier = oidc.randomPKCECodeVerifier();
        const nonce = oidc.randomNonce();
        const key = transactionKey(sessionBinding, state);
        const url = oidc.buildAuthorizationUrl(config, {
          redirect_uri: redirect.href,
          resource,
          scope: [...new Set(['openid', ...requestedScopes])].join(' '),
          code_challenge_method: 'S256',
          code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
          state, nonce,
        });
        await transactions.put(key, { verifier, nonce, expiresAt: now() + 300 });
        return url;
      } catch {
        throw new Payne0Error('login');
      }
    },

    async complete(sessionBinding: string, callbackUrl: URL): Promise<AccessIdentity & { accessToken: string }> {
      try {
        const callback = new URL(callbackUrl.href);
        const lookup = callback.searchParams.getAll('state');
        if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname ||
            callback.username || callback.password || callback.hash || lookup.length !== 1) {
          throw new Payne0Error('login');
        }
        const [state] = lookup;
        const transaction = await transactions.take(transactionKey(sessionBinding, state));
        if (!transaction || !Number.isSafeInteger(transaction.expiresAt) || transaction.expiresAt <= now()) {
          throw new Payne0Error('login');
        }
        const tokens = await oidc.authorizationCodeGrant(config, callback, {
          expectedState: state, expectedNonce: transaction.nonce,
          pkceCodeVerifier: transaction.verifier, idTokenExpected: true,
        });
        const claims = tokens.claims();
        const access = await verifyAccessToken(tokens.access_token);
        if (!claims || claims.sub !== access.subject || tokens.token_type.toLowerCase() !== 'bearer') {
          throw new Payne0Error('login');
        }
        return { ...access, expiresAt: Math.min(claims.exp, access.expiresAt), accessToken: tokens.access_token };
      } catch {
        throw new Payne0Error('login');
      }
    },
    verifyAccessToken,
  };
}
