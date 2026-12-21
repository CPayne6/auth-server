import { errors, Provider, type KoaContextWithOIDC } from 'oidc-provider';
import type { Request, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import type { Pool } from 'pg';
import { PostgresAdapter } from './adapter.js';
import type { Config } from './config.js';
import type { Payne0Store } from './db/index.js';
import type { VerifiedOwner } from './identity/index.js';

export function issuer(config: Config, pool: Pool, store: Payne0Store) {
  const owners = new WeakMap<IncomingMessage, VerifiedOwner>();
  function ttl(ctx: KoaContextWithOIDC) {
    const expiry = owners.get(ctx.req)?.expiresAt ?? ctx.oidc.entities.Grant?.exp;
    const remaining = (expiry ?? 0) - Math.floor(Date.now() / 1000) - 1;
    if (remaining <= 0) throw new errors.InvalidGrant('Authorization expired');
    return Math.min(remaining, 300);
  }
  async function registration(id: string) {
    const app = await store.getAppByClientId(id);
    if (!app) throw new errors.InvalidTarget();
    return app;
  }
  const provider = new Provider(config.issuer, {
    adapter: name => new PostgresAdapter(name, pool, store),
    jwks: config.jwks,
    cookies: {
      keys: config.cookieKeys,
      long: { secure: true, httpOnly: true, sameSite: 'lax' },
      short: { secure: true, httpOnly: true, sameSite: 'lax' },
    },
    enabledJWA: { idTokenSigningAlgValues: ['RS256'] },
    responseTypes: ['code'],
    scopes: ['openid'],
    clientAuthMethods: ['none'],
    pkce: { required: () => true },
    allowOmittingSingleRegisteredRedirectUri: false,
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      clientCredentials: { enabled: false },
      deviceFlow: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      dPoP: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx, client) => (await registration(client.clientId)).resource,
        useGrantedResource: () => true,
        async getResourceServerInfo(ctx, resource, client) {
          const app = await registration(client.clientId);
          if (resource !== app.resource || Array.isArray(ctx.oidc.params?.resource)) throw new errors.InvalidTarget();
          const permissions = await store.listPermissions(app.id);
          return {
            audience: app.resource, scope: permissions.map(p => p.name).join(' '),
            accessTokenFormat: 'jwt', jwt: { sign: { alg: 'RS256' } },
          };
        },
      },
    },
    ttl: {
      Session: ttl, Interaction: ttl, Grant: ttl, AccessToken: ttl, IdToken: ttl,
      AuthorizationCode: ctx => Math.min(60, ttl(ctx)),
    },
    interactions: { url: (_ctx, interaction) => '/interaction/' + interaction.uid },
    async findAccount(ctx, accountId) {
      const owner = owners.get(ctx.req);
      if (owner && owner.subject !== accountId) return undefined;
      if (!owner) {
        const code = ctx.oidc.entities.AuthorizationCode;
        if (!code || !code.clientId || ctx.oidc.entities.Grant?.accountId !== accountId) return undefined;
        const app = await registration(code.clientId);
        if (!code.redirectUri || !app.redirectUris.includes(code.redirectUri)) return undefined;
        const allowed = await store.effectivePermissionNames(app.id, { issuer: config.issuer, subject: accountId });
        if ([...code.scopes].some(s => s !== 'openid' && !allowed.includes(s))) return undefined;
      }
      return { accountId, claims: async () => ({ sub: accountId }) };
    },
    // Only first-party, operator-registered clients. Never grant a role by virtue of login.
    async loadExistingGrant(ctx) {
      const owner = owners.get(ctx.req);
      if (!owner || owner.subject !== ctx.oidc.account?.accountId) throw new errors.AccessDenied();
      const app = await registration(ctx.oidc.client!.clientId);
      const scopes = String(ctx.oidc.params?.scope ?? '').split(' ');
      const requested = scopes.filter(s => s !== 'openid');
      const permitted = await store.effectivePermissionNames(app.id, { issuer: config.issuer, subject: owner.subject });
      if (!scopes.includes('openid') || requested.some(s => !permitted.includes(s))) {
        throw new errors.InvalidScope('Requested scope unavailable', '');
      }
      const grant = new ctx.oidc.provider.Grant({ accountId: owner.subject, clientId: app.clientId });
      grant.addOIDCScope('openid');
      if (requested.length) grant.addResourceScope(app.resource, requested.join(' '));
      await grant.save();
      return grant;
    },
    renderError(ctx) { ctx.status = 400; ctx.body = { error: 'invalid_request' }; },
  });
  provider.proxy = true;
  const callback = provider.callback();
  return async (req: Request, res: Response, owner?: VerifiedOwner) => {
    // Private backend behind the issuer's TLS terminator. Never derive callback URLs from forwarded input.
    req.headers.host = new URL(config.issuer).host;
    req.headers['x-forwarded-proto'] = 'https';
    delete req.headers['x-forwarded-host'];
    if (owner) owners.set(req, owner);
    if (req.path.startsWith('/interaction/')) {
      if (!owner) throw Error('Missing owner');
      const interaction = await provider.interactionDetails(req, res);
      if (req.path !== '/interaction/' + interaction.uid || interaction.prompt.name !== 'login') {
        res.status(403).json({ error: 'denied' });
        return;
      }
      await provider.interactionFinished(req, res, { login: { accountId: owner.subject } }, { mergeWithLastSubmission: false });
      return;
    }
    await callback(req, res);
  };
}
