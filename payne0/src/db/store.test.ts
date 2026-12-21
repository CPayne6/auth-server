import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg, { type Pool } from 'pg';
import { migrate, Payne0Store } from './index.js';

const url = process.env.PAYNE0_TEST_DATABASE_URL;
const permissionError = { name:'StoreError', code:'conflict' };
const principal = {issuer:'https://issuer.example.invalid',subject:'owner-subject'};

test('registry persists across pool restart and rejects duplicate and cross-app grants atomically', { skip: !url }, async () => {
  const endpoint = new URL(url!);
  assert.equal(endpoint.hostname, '127.0.0.1');
  assert.equal(endpoint.pathname, '/payne0_test');
  const migrationPool = new pg.Pool({connectionString: url});
  const asRuntime = () => new pg.Pool({connectionString: url, options:'-c role=payne0_registry_fixture'});
  let runtime: Pool | undefined;
  try {
    const empty = await migrationPool.query("SELECT to_regnamespace('payne0') AS installed");
    assert.equal(empty.rows[0].installed, null, 'Use a fresh disposable database');

    await Promise.all([migrate(migrationPool), migrate(migrationPool)]);
    const installed = await migrationPool.query('SELECT count(*)::int AS count FROM payne0.schema_migrations');
    assert.equal(installed.rows[0].count, 1);

    await migrationPool.query('CREATE ROLE payne0_registry_fixture NOLOGIN');
    await migrationPool.query('GRANT USAGE ON SCHEMA payne0 TO payne0_registry_fixture');
    await migrationPool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON
      payne0.apps, payne0.redirect_uris, payne0.permissions, payne0.roles,
      payne0.role_permissions, payne0.role_assignments TO payne0_registry_fixture`);
    runtime = asRuntime();
    await assert.rejects(runtime.query('CREATE TABLE payne0.forbidden (id integer)'), {code:'42501'});
    await assert.rejects(runtime.query('SELECT name FROM payne0.schema_migrations'), {code:'42501'});
    const store = new Payne0Store(runtime);

    const callback = 'https://first.example.invalid/oauth/callback?channel=web';
    const input = {name:"Team's dashboard", clientId:'Fleet-One', redirectUris:[callback], resource:'urn:payne0:first'};
    const first = await store.createApp(input);
    const second = await store.createApp({name:'Other app', clientId:'Fleet-Two',
      redirectUris:['https://second.example.invalid/oauth/callback'], resource:'urn:payne0:second'});
    assert.equal((await store.getAppByClientId('Fleet-One'))?.resource, 'urn:payne0:first');
    assert.equal(await store.getAppByClientId('fleet-one'), null);
    assert.deepEqual((await store.getAppByClientId(first.clientId))?.redirectUris, [callback]);
    await assert.rejects(store.createApp(input), permissionError);
    await assert.rejects(store.createApp({...input, clientId:'wildcard',redirectUris:['https://first.example.invalid/*']}), {code:'invalid'});
    await assert.rejects(store.updateApp(first.id, {resource:second.resource}), permissionError);
    assert.equal((await store.getAppByClientId(first.clientId))?.resource, first.resource);

    const permission = await store.createPermission(first.id, {name:'task:read'});
    const foreign = await store.createPermission(second.id, {name:'task:read'});
    await assert.rejects(store.createPermission(first.id, {name:'task:read'}), permissionError);
    await assert.rejects(store.createPermission(first.id, {name:'openid'}), {code:'invalid'});
    const role = await store.createRole(first.id, {name:'Reader', permissionIds:[permission.id]});
    await assert.rejects(store.createRole(first.id, {name:'Broken',permissionIds:[foreign.id]}), permissionError);
    assert.deepEqual((await store.listRoles(first.id)).map(row => row.id), [role.id]);
    await assert.rejects(store.updateRole(first.id,role.id,{name:'Wrong scope',permissionIds:[foreign.id]}), permissionError);
    assert.deepEqual(await store.listRoles(first.id), [role]);
    await assert.rejects(store.assignRole(second.id, role.id, principal), permissionError);
    assert.equal(await store.assignRole(first.id, role.id, principal), true);
    assert.equal(await store.assignRole(first.id, role.id, principal), false);
    assert.deepEqual(await store.effectivePermissionNames(first.id, principal), ['task:read']);
    assert.deepEqual(await store.effectivePermissionNames(second.id, principal), []);
    assert.deepEqual(await store.effectivePermissionNames(first.id, {...principal,issuer:'https://other-issuer.example.invalid'}), []);
    assert.deepEqual(await store.effectivePermissionNames(first.id, {...principal,subject:'another-owner'}), []);

    const newCallback = 'https://first.example.invalid/oauth/callback/';
    await store.updateApp(first.id, { name:'New dashboard name', redirectUris:[newCallback] });
    await runtime.end();
    runtime = asRuntime();
    const restarted = new Payne0Store(runtime);
    assert.deepEqual((await restarted.getAppByClientId(first.clientId))?.redirectUris, [newCallback]);
    assert.deepEqual(await restarted.effectivePermissionNames(first.id, principal), ['task:read']);
    assert.equal((await restarted.listRoleAssignments(first.id)).length, 1);
    assert.equal(await restarted.revokeRole(first.id, role.id, principal), true);
    assert.deepEqual(await restarted.effectivePermissionNames(first.id, principal), []);
    await restarted.assignRole(first.id, role.id, principal);
    assert.equal(await restarted.deleteApp(first.id), true);
    assert.equal(await restarted.getAppByClientId(first.clientId), null);
    assert.deepEqual(await restarted.listRoleAssignments(first.id), []);
    assert.deepEqual(await restarted.listPermissions(second.id), [foreign]);
    const retainedRole = await restarted.createRole(second.id, {name:'Persistent reader',permissionIds:[foreign.id]});
    assert.equal(await restarted.assignRole(second.id, retainedRole.id, principal), true);
  } finally {
    await runtime?.end();
    await migrationPool.end();
  }
});
