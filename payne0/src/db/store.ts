import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './transaction.js';

export interface AppInput {
  name: string;
  clientId: string;
  redirectUris: readonly string[];
  resource: string;
}
export interface App extends Omit<AppInput, 'redirectUris'> {
  id: string;
  redirectUris: string[];
}

export interface PermissionInput { name: string; description?: string }
export interface Permission { id: string; appId: string; name: string; description: string }

export interface RoleInput { name: string; description?: string; permissionIds?: readonly string[] }
export interface Role extends Permission { permissionIds: string[] }
export interface Principal { issuer: string; subject: string }
export interface RoleAssignment extends Principal { appId: string; roleId: string }

const storeMessages = {
  invalid: 'Invalid Payne0 registry data',
  conflict: 'Payne0 registry entry already exists or conflicts with its scope',
  'not-found': 'Payne0 registry entry not found',
  unavailable: 'Payne0 registry is unavailable',
} as const;
export class StoreError extends Error {
  constructor(readonly code: keyof typeof storeMessages) {
    super(storeMessages[code]);
    this.name = 'StoreError';
  }
}

type Connection = Pool | PoolClient;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const clientIdPattern = /^[A-Za-z0-9._~-]{1,128}$/;
const permissionPattern = /^[a-z][a-z0-9._:-]{0,79}$/;
const control = /[\u0000-\u001f\u007f]/;

function invalid(): never { throw new StoreError('invalid'); }

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) invalid();
  return value.toLowerCase();
}

function label(value: unknown): string {
  if (typeof value !== 'string' || control.test(value)) invalid();
  const clean = value.trim();
  if (!clean || clean.length > 120) invalid();
  return clean;
}

function description(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 1000 || control.test(value)) invalid();
  return value;
}

function permissionName(value: unknown): string {
  if (typeof value !== 'string' || !permissionPattern.test(value) || value === 'openid' || value === 'offline_access') invalid();
  return value;
}

function boundedUri(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\\]/.test(value) || control.test(value)) invalid();
  return value;
}

function redirectUri(value: unknown): string {
  const input = boundedUri(value);
  let url: URL;
  try { url = new URL(input); } catch { return invalid(); }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) || url.username || url.password || /[#*]/.test(input)) invalid();
  return input;
}

function validatePrincipal(input: Principal): Principal {
  const issuer = boundedUri(input.issuer);
  let url: URL;
  try { url = new URL(issuer); } catch { return invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(issuer)) invalid();
  if (typeof input.subject !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(input.subject)) invalid();
  return { issuer, subject: input.subject };
}

function uniqueList(input: unknown, convert: (item: unknown) => string, min: number, max: number): string[] {
  if (!Array.isArray(input) || input.length < min || input.length > max) invalid();
  const values = Array.from(input, convert);
  if (new Set(values).size !== values.length) invalid();
  return values;
}

function storageError(error: unknown): StoreError {
  if (error instanceof StoreError) return error;
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === '23505' || code === '23503') return new StoreError('conflict');
  if (code === '23514' || code === '22P02' || code === '22001') return new StoreError('invalid');
  return new StoreError('unavailable');
}

async function storage<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) { throw storageError(error); }
}

const appView = `SELECT a.id, a.name, a.client_id AS "clientId", a.resource,
  ARRAY(SELECT r.uri FROM payne0.redirect_uris r WHERE r.app_id = a.id ORDER BY r.uri) AS "redirectUris"
  FROM payne0.apps a`;
const roleView = `SELECT r.id, r.app_id AS "appId", r.name, r.description,
  ARRAY(SELECT binding.permission_id FROM payne0.role_permissions binding
    WHERE binding.app_id = r.app_id AND binding.role_id = r.id ORDER BY binding.permission_id) AS "permissionIds"
  FROM payne0.roles r`;
const permissionColumns = 'id, app_id AS "appId", name, description';

async function loadApp(db: Connection, appId: string, lock = false): Promise<App> {
  const result = await db.query<App>(appView+' WHERE a.id = $1'+(lock ? ' FOR UPDATE OF a' : ''), [appId]);
  if (!result.rows[0]) throw new StoreError('not-found');
  return result.rows[0];
}

async function loadRole(db: Connection, appId: string, roleId: string): Promise<Role> {
  const result = await db.query<Role>(roleView+' WHERE r.app_id = $1 AND r.id = $2', [appId, roleId]);
  if (!result.rows[0]) throw new StoreError('not-found');
  return result.rows[0];
}

export class Payne0Store {
  constructor(private readonly pool: Pool) {}

  async listApps(): Promise<App[]> {
    return storage(async () => (await this.pool.query<App>(appView+' ORDER BY a.name, a.id')).rows);
  }

  async getAppByClientId(clientId: string): Promise<App | null> {
    if (typeof clientId !== 'string' || !clientIdPattern.test(clientId)) return null;
    return storage(async () => (await this.pool.query<App>(appView+' WHERE a.client_id = $1', [clientId])).rows[0] ?? null);
  }

  async createApp(input: AppInput): Promise<App> {
    const id = randomUUID();
    const name = label(input.name);
    const clientId = input.clientId;
    if (typeof clientId !== 'string' || !clientIdPattern.test(clientId)) invalid();
    const resource = boundedUri(input.resource);
    const redirects = uniqueList(input.redirectUris, redirectUri, 1, 24);
    return storage(() => transaction(this.pool, async client => {
      await client.query('INSERT INTO payne0.apps (id,name,client_id,resource) VALUES ($1,$2,$3,$4)', [id, name, clientId, resource]);
      await client.query('INSERT INTO payne0.redirect_uris (app_id,uri) SELECT $1, unnest($2::text[])', [id, redirects]);
      return loadApp(client, id);
    }));
  }

  async updateApp(id: string, input: Partial<AppInput>): Promise<App> {
    const appId = identifier(id);
    const name = input.name === undefined ? null : label(input.name);
    const redirects = input.redirectUris === undefined ? null : uniqueList(input.redirectUris, redirectUri, 1, 24);
    return storage(() => transaction(this.pool, async client => {
      const app = await loadApp(client, appId, true);
      // A resource or client-ID change must be a new registration, so existing grants cannot move.
      if ((input.clientId !== undefined && input.clientId !== app.clientId) ||
          (input.resource !== undefined && input.resource !== app.resource)) throw new StoreError('conflict');
      if (name !== null) await client.query('UPDATE payne0.apps SET name = $2 WHERE id = $1', [appId, name]);
      if (redirects !== null) {
        await client.query('DELETE FROM payne0.redirect_uris WHERE app_id = $1', [appId]);
        await client.query('INSERT INTO payne0.redirect_uris (app_id,uri) SELECT $1, unnest($2::text[])', [appId, redirects]);
      }
      return loadApp(client, appId);
    }));
  }

  async deleteApp(id: string): Promise<boolean> {
    return storage(async () => (await this.pool.query('DELETE FROM payne0.apps WHERE id = $1', [identifier(id)])).rowCount === 1);
  }

  async listPermissions(appId: string): Promise<Permission[]> {
    return storage(async () => (await this.pool.query<Permission>(
      'SELECT '+permissionColumns+' FROM payne0.permissions WHERE app_id = $1 ORDER BY name', [identifier(appId)],
    )).rows);
  }

  async createPermission(appId: string, input: PermissionInput): Promise<Permission> {
    const params = [identifier(appId), randomUUID(), permissionName(input.name), description(input.description)];
    return storage(async () => (await this.pool.query<Permission>(
      'INSERT INTO payne0.permissions (app_id,id,name,description) VALUES ($1,$2,$3,$4) RETURNING '+permissionColumns, params,
    )).rows[0]);
  }

  async updatePermission(appId: string, id: string, input: Partial<PermissionInput>): Promise<Permission> {
    const params = [identifier(appId), identifier(id), input.name === undefined ? null : permissionName(input.name),
      input.description === undefined ? null : description(input.description)];
    return storage(async () => {
      const result = await this.pool.query<Permission>(`UPDATE payne0.permissions
        SET name = COALESCE($3,name), description = COALESCE($4,description)
        WHERE app_id = $1 AND id = $2 RETURNING `+permissionColumns, params);
      if (!result.rows[0]) throw new StoreError('not-found');
      return result.rows[0];
    });
  }

  async deletePermission(appId: string, id: string): Promise<boolean> {
    return storage(async () => (await this.pool.query('DELETE FROM payne0.permissions WHERE app_id = $1 AND id = $2',
      [identifier(appId), identifier(id)])).rowCount === 1);
  }

  async listRoles(appId: string): Promise<Role[]> {
    return storage(async () => (await this.pool.query<Role>(roleView+' WHERE r.app_id = $1 ORDER BY r.name', [identifier(appId)])).rows);
  }

  async createRole(appId: string, input: RoleInput): Promise<Role> {
    const scope = identifier(appId);
    const id = randomUUID();
    const name = label(input.name);
    const detail = description(input.description);
    const permissions = uniqueList(input.permissionIds ?? [], identifier, 0, 128);
    return storage(() => transaction(this.pool, async client => {
      await client.query('INSERT INTO payne0.roles (app_id,id,name,description) VALUES ($1,$2,$3,$4)', [scope, id, name, detail]);
      await client.query(`INSERT INTO payne0.role_permissions (app_id,role_id,permission_id)
        SELECT $1, $2, unnest($3::uuid[])`, [scope, id, permissions]);
      return loadRole(client, scope, id);
    }));
  }

  async updateRole(appId: string, id: string, input: Partial<RoleInput>): Promise<Role> {
    const scope = identifier(appId);
    const roleId = identifier(id);
    const name = input.name === undefined ? null : label(input.name);
    const detail = input.description === undefined ? null : description(input.description);
    const permissions = input.permissionIds === undefined ? null : uniqueList(input.permissionIds, identifier, 0, 128);
    return storage(() => transaction(this.pool, async client => {
      const updated = await client.query(`UPDATE payne0.roles
        SET name = COALESCE($3,name), description = COALESCE($4,description)
        WHERE app_id = $1 AND id = $2`, [scope, roleId, name, detail]);
      if (!updated.rowCount) throw new StoreError('not-found');
      if (permissions !== null) {
        await client.query('DELETE FROM payne0.role_permissions WHERE app_id = $1 AND role_id = $2', [scope, roleId]);
        await client.query(`INSERT INTO payne0.role_permissions (app_id,role_id,permission_id)
          SELECT $1, $2, unnest($3::uuid[])`, [scope, roleId, permissions]);
      }
      return loadRole(client, scope, roleId);
    }));
  }

  async deleteRole(appId: string, id: string): Promise<boolean> {
    return storage(async () => (await this.pool.query('DELETE FROM payne0.roles WHERE app_id = $1 AND id = $2',
      [identifier(appId), identifier(id)])).rowCount === 1);
  }

  async listRoleAssignments(appId: string): Promise<RoleAssignment[]> {
    return storage(async () => (await this.pool.query<RoleAssignment>(
      `SELECT app_id AS "appId", role_id AS "roleId", issuer, subject
       FROM payne0.role_assignments WHERE app_id = $1 ORDER BY issuer, subject, role_id`, [identifier(appId)],
    )).rows);
  }

  async assignRole(appId: string, roleId: string, principal: Principal): Promise<boolean> {
    const {issuer, subject} = validatePrincipal(principal);
    const params = [identifier(appId), identifier(roleId), issuer, subject];
    return storage(async () => (await this.pool.query(`INSERT INTO payne0.role_assignments (app_id,role_id,issuer,subject)
      VALUES ($1,$2,$3,$4) ON CONFLICT (app_id,issuer,subject,role_id) DO NOTHING`, params)).rowCount === 1);
  }

  async revokeRole(appId: string, roleId: string, principal: Principal): Promise<boolean> {
    const {issuer, subject} = validatePrincipal(principal);
    const params = [identifier(appId), identifier(roleId), issuer, subject];
    return storage(async () => (await this.pool.query(`DELETE FROM payne0.role_assignments
      WHERE app_id = $1 AND role_id = $2 AND issuer = $3 AND subject = $4`, params)).rowCount === 1);
  }

  /** The caller binds the verified principal and registered app before reading claims. */
  async effectivePermissionNames(appId: string, principal: Principal): Promise<string[]> {
    const {issuer, subject} = validatePrincipal(principal);
    const params = [identifier(appId), issuer, subject];
    return storage(async () => (await this.pool.query<{name: string}>(`SELECT DISTINCT p.name
      FROM payne0.role_assignments a
      JOIN payne0.role_permissions rp ON rp.app_id = a.app_id AND rp.role_id = a.role_id
      JOIN payne0.permissions p ON p.app_id = rp.app_id AND p.id = rp.permission_id
      WHERE a.app_id = $1 AND a.issuer = $2 AND a.subject = $3 ORDER BY p.name`, params)).rows.map(row => row.name));
  }
}
