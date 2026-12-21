import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const fleet = {
  id: 'fixture-fleet', name: 'Fleet Zero', clientId: 'fleet-zero',
  resource: 'https://fleet.example.invalid/api', redirectUris: ['https://fleet.example.invalid/callback'],
};
const permission = {
  id: 'fixture-read', appId: fleet.id, name: 'fleet.read', description: 'Read existing tasks',
};
const role = {
  id: 'fixture-viewer', appId: fleet.id, name: 'Viewer', description: 'Read-only operations',
  permissionIds: [permission.id],
};
const assets = new Map([
  ['/admin/', ['index.html', 'text/html; charset=utf-8']],
  ['/admin/dashboard.css', ['dashboard.css', 'text/css; charset=utf-8']],
  ['/admin/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
]);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

export async function dashboardFixture(options = {}) {
  const state = {
    apps: options.empty ? [] : [structuredClone(fleet)],
    permissions: options.empty ? [] : [structuredClone(permission)],
    roles: options.empty ? [] : [structuredClone(role)],
    failure: options.failure,
    writes: [],
  };
  let origin;
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, origin).pathname;
      const asset = assets.get(pathname);
      if (asset) {
        const [file, type] = asset;
        response.writeHead(200, {
          'Content-Type': type,
          'Content-Security-Policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
        });
        response.end(await readFile(new URL('../dashboard/' + file, import.meta.url)));
        return;
      }
      const route = /^\/admin\/api\/apps(?:\/([a-z0-9_-]+)(?:\/(permissions|roles)(?:\/([a-z0-9_-]+))?)?)?$/i.exec(pathname);
      if (!route) { json(response, 404, { error: 'not_found' }); return; }
      if (state.failure) { json(response, state.failure, { error: 'fixture-private-backend-detail' }); return; }
      const [, appOrRecord, nested, scopedRecord] = route;
      const collection = nested ?? 'apps';
      const appId = nested ? appOrRecord : null;
      const recordId = nested ? scopedRecord : appOrRecord;
      if (appId && !state.apps.some(app => app.id === appId)) {
        json(response, 404, { error: 'not_found' }); return;
      }
      const entries = state[collection];
      const inScope = item => !nested || item.appId === appId;
      if (request.method === 'GET' && !recordId) {
        json(response, 200, { items: entries.filter(inScope) });
        return;
      }
      if (request.headers.origin !== origin || request.headers['x-payne0-request'] !== 'dashboard' ||
          request.headers['content-type'] !== 'application/json') {
        json(response, 403, { error: 'denied' });
        return;
      }
      if (state.mutationFailure) { json(response, state.mutationFailure, { error: 'fixture-private-backend-detail' }); return; }
      let body = '';
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      if (collection === 'roles' && !input.permissionIds.every(id =>
        state.permissions.some(item => item.id === id && item.appId === appId))) {
        json(response, 400, { error: 'invalid_request' });
        return;
      }
      if (request.method === 'POST' && !recordId) {
        const item = { ...input, id: randomUUID(), ...(appId ? { appId } : {}) };
        entries.push(item);
        state.writes.push({ method: 'POST', collection, appId, input });
        json(response, 201, item);
        return;
      }
      if (request.method === 'PATCH' && recordId) {
        if (collection === 'apps' && (Object.hasOwn(input, 'clientId') || Object.hasOwn(input, 'resource'))) {
          json(response, 400, { error: 'invalid_request' });
          return;
        }
        const item = entries.find(entry => entry.id === recordId && inScope(entry));
        if (!item) { json(response, 404, { error: 'not_found' }); return; }
        Object.assign(item, input);
        state.writes.push({ method: 'PATCH', collection, appId, input });
        json(response, 200, item);
        return;
      }
      json(response, 405, { error: 'invalid_request' });
    } catch {
      json(response, 500, { error: 'unavailable' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    state,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
