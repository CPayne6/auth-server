# Payne0 client

A standalone Node.js 22.17+ SDK for first-party apps using the Payne0 issuer.
It uses [openid-client](https://github.com/panva/openid-client) for OIDC discovery
and public authorization-code exchange with S256 PKCE, state and nonce. It verifies
RS256 signatures on both the ID token and the API access token.

## Integrate an app

Register one client ID, an exact HTTPS callback URL, and a unique HTTPS API
audience in Payne0 for each app. The issuer's admin API and dashboard require HTTPS
callbacks. Use a callback path without a query or fragment, and use a separate
SDK instance for each registration that shares the issuer.

Build the package with `npm ci --ignore-scripts && npm run build` in this directory.
Import the built SDK into the app backend.

```ts
import { createPayne0Client } from '@payne0/client';

const payne0 = await createPayne0Client({
  issuer: 'https://login.example.com',
  clientId: 'first-app',
  redirectUri: 'https://first.example.com/auth/callback',
  audience: 'https://first.example.com/api',
  scopes: ['app.read'],
  transactions,
});

// GET /auth/start
const authorizationUrl = await payne0.begin(preLoginSessionId);

// GET /auth/callback
const callback = new URL('https://first.example.com/auth/callback');
callback.search = receivedQuery;
const login = await payne0.complete(preLoginSessionId, callback);

// In the API handler, require the Bearer credential.
const identity = await payne0.verifyAccessToken(bearerToken);
```

The app supplies `transactions` and `preLoginSessionId`. Use a server-managed,
cryptographically random session identifier with at least 32 characters. For web
apps, a secure, HttpOnly, SameSite=Lax cookie can carry the session through the
redirect. Read the same session on return, construct the callback from the registered
URL and received query, and rotate the session identifier after successful login.
The SDK consumes the transaction before contacting the token endpoint. Start a new
login after a denial or failed exchange.

Implement `TransactionStore.put` with private five-minute expiry and conflict
rejection. Implement `take` as one atomic read-and-delete, such as Redis `GETDEL`
or PostgreSQL `DELETE … RETURNING`. Share the store across replicas that can receive
the same callback. Never store the PKCE verifier in client-side state or log callback
queries, tokens or transaction contents.

Pass an empty scopes array for sign-in only. If the app requests API scopes, the
SDK requires them on the access token. Keep any access token server-side when using
a backend session. Use `expiresAt` (Unix seconds) as the maximum login-session
expiry. ID tokens are verified for the client ID and never accepted as API
credentials. The API token must match both the resource audience and the client ID.
Payne0 has neither client secrets nor refresh tokens.

## Test against the issuer

`npm test` builds the SDK and runs tests. CI runs the two-app integration test
when the SDK or issuer changes. To run it locally,
build the sibling `payne0/` service and set `PAYNE0_CLIENT_TEST_DATABASE_URL` to an
empty, disposable `payne0_client_test` database on `127.0.0.1`. The test uses
ephemeral signing material, local HTTP and a simulated Access owner. It does not
need a production issuer, client secret or administrator credentials.
