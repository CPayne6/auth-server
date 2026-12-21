import { errors, type Adapter, type AdapterPayload } from 'oidc-provider';
import type { Pool } from 'pg';
import type { Payne0Store } from './db/index.js';

// Implements the documented oidc-provider 9.16.2 adapter contract.
// https://github.com/panva/node-oidc-provider/blob/v9.16.2/example/my_adapter.js
export class PostgresAdapter implements Adapter {
  constructor(private readonly model: string, private readonly pool: Pool, private readonly store: Payne0Store) {}

  async find(id: string): Promise<AdapterPayload | undefined> {
    if (this.model === 'Client') {
      const app = await this.store.getAppByClientId(id);
      if (!app) return;
      return {
        client_id: app.clientId, redirect_uris: app.redirectUris,
        response_types: ['code'], grant_types: ['authorization_code'],
        token_endpoint_auth_method: 'none', id_token_signed_response_alg: 'RS256',
      };
    }
    return this.lookup('id', id);
  }

  private async lookup(field: 'id' | 'uid', value: string) {
    const column = field === 'id' ? 'id' : "(payload->>'uid')";
    const result = await this.pool.query<{ payload: AdapterPayload }>(
      `SELECT payload FROM payne0.oidc_artifacts
       WHERE model=$1 AND ${column}=$2 AND expires_at > now() ORDER BY expires_at DESC LIMIT 1`,
      [this.model, value]);
    return result.rows[0]?.payload;
  }

  findByUid(uid: string) { return this.lookup('uid', uid); }
  async findByUserCode() { return undefined; } // Device flow is disabled.

  async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
    if (this.model === 'Client' || !expiresIn || expiresIn <= 0) throw Error('Invalid artifact lifetime');
    await this.pool.query(`INSERT INTO payne0.oidc_artifacts(model,id,payload,expires_at)
      VALUES ($1,$2,$3,now()+$4 * interval '1 second')
      ON CONFLICT (model,id) DO UPDATE SET payload=EXCLUDED.payload,expires_at=EXCLUDED.expires_at
      WHERE NOT (oidc_artifacts.payload ? 'consumed')`, [this.model, id, payload, expiresIn]);
  }

  async consume(id: string) {
    const result = await this.pool.query(`UPDATE payne0.oidc_artifacts
      SET payload = payload || jsonb_build_object('consumed', floor(extract(epoch FROM now()))::bigint)
      WHERE model=$1 AND id=$2 AND expires_at > now() AND NOT (payload ? 'consumed')`, [this.model, id]);
    if (result.rowCount !== 1) throw new errors.InvalidGrant('Code unavailable');
  }

  async destroy(id: string) {
    await this.pool.query('DELETE FROM payne0.oidc_artifacts WHERE model=$1 AND id=$2', [this.model, id]);
  }

  async revokeByGrantId(grantId: string) {
    await this.pool.query("DELETE FROM payne0.oidc_artifacts WHERE payload->>'grantId'=$1", [grantId]);
  }
}
