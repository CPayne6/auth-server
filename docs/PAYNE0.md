# Payne0 private container

Build and run Payne0 separately from other applications. The example uses Docker Engine 28 or later, Compose v2, and a dedicated PostgreSQL 17 database on a private route reachable from the container. It publishes only `127.0.0.1:3213`. Keep the Compose bridge dedicated to this service and connect it to the trusted HTTPS terminator on the Docker host. Keep the database and health endpoint private. [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

## PostgreSQL roles

Have a PostgreSQL administrator create a dedicated database and two regular login roles. Set their distinct passwords through your private database administration channel. Grant the migration role connection and schema creation rights on this database only. Give the runtime role connection rights and no membership in the migration role. [PostgreSQL privileges](https://www.postgresql.org/docs/17/ddl-priv.html)

```sql
CREATE ROLE payne0_migrate LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE payne0_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE payne0;
REVOKE ALL ON DATABASE payne0 FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE payne0 TO payne0_migrate;
GRANT CONNECT ON DATABASE payne0 TO payne0_runtime;
```

Run the one-shot migration with the migration role. After it completes, connect to `payne0` as an administrator or schema owner and grant the runtime only the operations used by the service.

```sql
GRANT USAGE ON SCHEMA payne0 TO payne0_runtime;
GRANT SELECT ON payne0.schema_migrations, payne0.role_assignments TO payne0_runtime;
GRANT SELECT, INSERT, UPDATE ON payne0.apps, payne0.permissions, payne0.roles TO payne0_runtime;
GRANT SELECT, INSERT, DELETE ON payne0.redirect_uris, payne0.role_permissions TO payne0_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON payne0.oidc_artifacts TO payne0_runtime;
```

The long-running service uses the runtime connection to verify the applied migrations and serve requests. Provision role assignments through separate trusted database access. The dashboard manages applications, permissions and roles.

## Private settings and startup

Keep the operator Compose environment file, configuration and signing JWKS in a private directory outside the repository. Set these names in the private Compose environment file.

| Setting | Value |
| --- | --- |
| `PAYNE0_CONFIG_PATH` | Absolute host path to the configuration JSON, with `issuer`, `cookieKeys`, and `jwksFile` as described in the [service guide](../payne0/README.md). Set `jwksFile` within the JSON to `/run/payne0/jwks.json`. |
| `PAYNE0_JWKS_PATH` | Absolute host path to the private signing JWKS. |
| `PAYNE0_DATABASE_URL` | PostgreSQL URL for the restricted runtime login. |
| `PAYNE0_MIGRATION_URL` | PostgreSQL URL for the schema owner, used by the one-shot migration container only. |
| `PAYNE0_CF_ACCESS_TEAM`, `PAYNE0_CF_ACCESS_AUD`, `PAYNE0_OWNER_EMAIL` | Exact Access team slug, issuer application audience, and allowed owner email. |

Use mode 600 or 400 for both mounted files and assign ownership so the non-root container account, UID 1000 in the Node image, can read them. With rootless or user-namespace remapping, use the mapped host UID. Keep the issuer's private RSA JWKs and cookie keys stable across restarts, back them up privately, and distribute only the public keys returned by `/jwks`. Coordinate signing key rotation with clients and verify the published key IDs. [Docker rootless UID mapping](https://docs.docker.com/engine/security/rootless/uid-gid-mapping/)

From the repository root, build and migrate before starting the service. Apply the runtime grants after the migration command and before starting Payne0.

```sh
docker compose --env-file /absolute/private/payne0.env -f payne0/compose.yaml build payne0
docker compose --env-file /absolute/private/payne0.env -f payne0/compose.yaml run --rm migrate
# Apply the runtime database grants above.
docker compose --env-file /absolute/private/payne0.env -f payne0/compose.yaml up -d --wait payne0
```

Follow the [service ingress guide](../payne0/README.md#ingress-and-clients) to protect the admin and user interaction routes with Access. Strip incoming identity headers at the trusted proxy and forward only the signed assertion it receives from Access. The `/admin/` page, its static assets and the admin API require the verified owner identity.

## Register two distinct clients

Set the app name, unique client ID, exact HTTPS callback URLs and unique HTTPS API audience in the owner dashboard. For example, register two public clients with separate callbacks and resources.

| Client ID | Callback URL | API audience |
| --- | --- | --- |
| `app-one` | `https://one.example.invalid/callback` | `https://one.example.invalid/api` |
| `app-two` | `https://two.example.invalid/callback` | `https://two.example.invalid/api` |

Both clients use authorization code with S256 PKCE and client authentication method `none`. Each API validates the issued token for its own audience and scoped permissions. Configure each app's permissions and roles separately.
