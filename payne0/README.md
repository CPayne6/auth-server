# Payne0

This standalone NestJS service uses [oidc-provider](https://github.com/panva/node-oidc-provider/tree/v9.16.2)
for OpenID Connect and PostgreSQL for registrations, grants, interactions and sessions.
It supports one verified Cloudflare Access owner and multiple first-party public clients.
There is no public signup, dynamic client registration, password flow or refresh token.

## Private runtime settings

Use Node 24 and PostgreSQL 17. From this directory run `npm ci --ignore-scripts`,
`npm run build` and `npm start`. Keep `migrations/` and `dashboard/` beside `dist/`.
Keep all runtime files and credentials outside the checkout.

* Set `PAYNE0_CONFIG_FILE` to an absolute path to a private JSON object with exactly
  `issuer` (HTTPS origin without a trailing slash), `cookieKeys` (nonempty array of
  independent random secrets of at least 32 characters, newest first), and `jwksFile`
  (absolute path to a private JSON Web Key Set). Both files require private permissions
  such as 0600 on Linux. Use private RSA keys of at least 2048 bits with unique `kid`,
  `use=sig` and `alg=RS256`. Keep the keys stable across restarts.
* Set `PAYNE0_CF_ACCESS_TEAM` to the Access team slug, `PAYNE0_CF_ACCESS_AUD` to its
  application audience and `PAYNE0_OWNER_EMAIL` to the exact allowed email.
* Set `PAYNE0_DATABASE_URL` to a dedicated private PostgreSQL database. Optionally
  provide `PAYNE0_MIGRATION_URL` for schema ownership and migrations on startup.
  A separate runtime role needs schema usage and read/write access to application
  tables, including `oidc_artifacts`. Protect this database like session credentials.
  Migration 0002 rejects duplicate audiences. Resolve any duplicates before upgrading.
* The default listener is `127.0.0.1:3213`. Override `PAYNE0_PORT` or set `PAYNE0_HOST`
  to `0.0.0.0` only inside an isolated container with private ingress. This service
  assumes a TLS terminator. Do not expose its plaintext socket publicly.

## Ingress and clients

Protect `/admin/` and descendants, `/auth`, `/auth/*` and `/interaction/*` with Access.
Strip untrusted identity headers at ingress and forward the signed Access JWT.
Allow protocol access to discovery, `GET /jwks` and `POST /token`. Keep `/health` private.
Do not log assertion headers, cookies, authorization queries or token request/response bodies.

Use the dashboard at `/admin/` to register a client with exact HTTPS callbacks and its own
unique HTTPS API audience. Client ID and audience cannot change. Roles and permissions
belong to one app. The app must request `openid` with any permitted scopes. No permission
is implicit. Assignments currently require trusted store access via `assignRole` with
the Payne0 issuer and token subject. Assignment management is outside the dashboard.

Discover the issuer at `/.well-known/openid-configuration`. Use authorization code,
S256 PKCE and token endpoint auth method `none`. Send one registered `resource` or
use the app default. Bind state, nonce and verifier to the initiating client session.
Validate ID tokens for the client ID and access tokens for the API audience, issuer,
signature, expiry and required scope. Never accept an ID token as an API credential.
Access tokens are signed JWTs bounded by owner proof expiry and at most five minutes.
Removing a role blocks future exchanges but already issued JWTs may remain valid until expiry.

## Tests

`npm test` builds and runs unit tests. PostgreSQL suites require two distinct, empty,
disposable databases on 127.0.0.1. Set `PAYNE0_TEST_DATABASE_URL` for database
`payne0_test` and `PAYNE0_ISSUER_TEST_DATABASE_URL` for `payne0_issuer_test`.
Suites skip when their variable is absent. CI runs them in separate jobs.
Issuer tests use temporary signing keys and a simulated Access identity. Signed Access
assertions are tested separately with local fixtures. No live login or deployment is tested.
