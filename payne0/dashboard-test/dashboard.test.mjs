import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { dashboardFixture } from './fixture.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PAYNE0_TEST_BROWSER,
  });
});
after(async () => { await browser?.close(); });

async function open(t, options = {}) {
  const fixture = await dashboardFixture(options);
  const context = await browser.newContext({ viewport: options.viewport ?? { width: 1440, height: 900 } });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === fixture.origin) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  t.after(async () => {
    await context.close();
    await fixture.close();
  });
  await page.goto(fixture.origin + '/admin/' + (options.hash ?? ''));
  return { page, ...fixture };
}

async function snapshot(page, name) {
  const directory = process.env.PAYNE0_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, name + '.png'), fullPage: true });
}

test('creates and edits applications, app-scoped permissions and roles in the browser', async t => {
  const { page, state } = await open(t);
  await page.getByRole('button', { name: 'Manage Fleet Zero', exact: true }).waitFor();
  await snapshot(page, 'payne0-apps-desktop');

  await page.getByRole('button', { name: 'New app' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Test Workspace');
  await page.getByLabel('Client ID').fill('test-workspace');
  await page.getByLabel('Allowed callback URLs').fill('http://test.example.invalid/callback');
  await page.getByLabel('API audience').fill('https://test.example.invalid/api');
  await page.getByRole('button', { name: 'Create app' }).click();
  assert.equal(state.writes.length, 0);
  await page.getByLabel('Allowed callback URLs').fill('https://test.example.invalid/callback\nhttps://test.example.invalid/finish');
  await page.getByLabel('API audience').fill('https://Test.example.invalid/api');
  await page.getByRole('button', { name: 'Create app' }).click();
  assert.equal(state.writes.length, 0);
  await page.getByLabel('API audience').fill('https://test.example.invalid/api');
  await page.getByRole('button', { name: 'Create app' }).click();
  await page.getByRole('button', { name: 'Edit Test Workspace' }).waitFor();
  assert.deepEqual(state.writes[0].input, {
    name: 'Test Workspace', clientId: 'test-workspace', resource: 'https://test.example.invalid/api',
    redirectUris: ['https://test.example.invalid/callback', 'https://test.example.invalid/finish'],
  });
  await page.getByRole('button', { name: 'Edit Test Workspace' }).click();
  assert.equal(await page.getByLabel('Client ID').getAttribute('readonly'), '');
  assert.equal(await page.getByLabel('API audience').getAttribute('readonly'), '');
  await page.getByLabel('Allowed callback URLs').fill('https://test.example.invalid/new-callback');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('cell', { name: 'https://test.example.invalid/new-callback' }).waitFor();
  assert.equal(Object.hasOwn(state.writes[1].input, 'clientId'), false);
  assert.equal(Object.hasOwn(state.writes[1].input, 'resource'), false);
  assert.equal(state.apps[1].resource, 'https://test.example.invalid/api');

  await page.getByRole('button', { name: 'Manage Fleet Zero' }).click();
  await page.getByRole('cell', { name: 'fleet.read', exact: true }).waitFor();
  await page.getByLabel('Application', { exact: true }).selectOption({ label: 'Test Workspace' });
  await page.getByText('No permissions yet').waitFor();
  await page.getByRole('button', { name: 'New permission' }).click();
  await page.getByLabel('Permission scope').fill('openid');
  await page.getByRole('button', { name: 'Create permission' }).click();
  assert.equal(state.writes.length, 2);
  await page.getByLabel('Permission scope').fill('workspace.read');
  await page.getByRole('button', { name: 'Create permission' }).click();
  await page.getByRole('button', { name: 'Edit workspace.read' }).click();
  await page.getByLabel('Permission scope').fill('workspace.view');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('cell', { name: 'workspace.view', exact: true }).waitFor();
  assert.equal(state.writes[2].appId, state.apps[1].id);

  await page.getByRole('link', { name: 'Roles' }).click();
  await page.getByText('No roles yet').waitFor();
  await page.getByRole('button', { name: 'New role' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Observer');
  await page.getByRole('checkbox', { name: 'workspace.view', exact: true }).check();
  assert.equal(await page.getByRole('checkbox', { name: /fleet.read/ }).count(), 0);
  await snapshot(page, 'payne0-role-editor');
  await page.getByRole('button', { name: 'Create role' }).click();
  await page.getByRole('cell', { name: 'workspace.view' }).waitFor();
  const scopedPermission = state.permissions.find(item => item.name === 'workspace.view');
  assert.deepEqual(state.roles[1].permissionIds, [scopedPermission.id]);
  await page.getByRole('button', { name: 'Edit Observer' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Workspace observer');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('button', { name: 'Edit Workspace observer' }).waitFor();
  await page.getByLabel('Application', { exact: true }).selectOption({ label: 'Fleet Zero' });
  await page.getByRole('cell', { name: 'fleet.read' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Edit Workspace observer' }).count(), 0);
});

test('empty, denied and recoverable load states contain no fake production rows or raw backend errors', async t => {
  const { page, state } = await open(t, { empty: true });
  await page.getByText('No apps yet').waitFor();
  assert.equal(await page.getByRole('table').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'New app' }).isEnabled(), true);
  state.failure = 503;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText('Could not load apps').waitFor();
  assert.equal(await page.getByText('fixture-private-backend-detail').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'New app' }).isEnabled(), false);
  state.failure = 403;
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Access denied').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  state.failure = undefined;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await page.getByText('No apps yet').waitFor();
  state.mutationFailure = 409;
  await page.getByRole('button', { name: 'New app' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Conflicting app');
  await page.getByLabel('Client ID').fill('already-used');
  await page.getByLabel('Allowed callback URLs').fill('https://test.example.invalid/callback');
  await page.getByLabel('API audience').fill('https://test.example.invalid/api');
  await page.getByRole('button', { name: 'Create app' }).click();
  await page.getByText(/conflicts with an existing record/).waitFor();
  assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Conflicting app');
  assert.equal(await page.getByText('fixture-private-backend-detail').count(), 0);
  assert.equal(state.writes.length, 0);
});

test('mobile retains table labels, keyboard skip navigation and editable roles without overflow', async t => {
  const { page } = await open(t, { viewport: { width: 390, height: 844 }, hash: '#roles' });
  await page.getByLabel('Application', { exact: true }).selectOption({ label: 'Fleet Zero' });
  await page.getByRole('cell', { name: 'fleet.read' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await snapshot(page, 'payne0-roles-mobile');
  await page.getByRole('link', { name: 'Skip to content' }).focus();
  assert.equal(await page.getByRole('link', { name: 'Skip to content' }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('main').evaluate(el => el === document.activeElement), true);
  assert.equal(new URL(page.url()).hash, '#roles');
  await page.getByRole('button', { name: 'Edit Viewer' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const bounds = await dialog.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: 'Edit Viewer' }).evaluate(el => el === document.activeElement), true);
});
