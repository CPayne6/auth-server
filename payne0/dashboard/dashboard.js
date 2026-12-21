const API = '/admin/api/apps';
const pages = {
  apps: {
    title: 'Apps',
    singular: 'app',
    headings: ['Application', 'Callback URLs', 'API audience'],
    empty: 'Use New app to register your first client.',
  },
  permissions: {
    title: 'API permissions',
    singular: 'permission',
    headings: ['Permission'],
    empty: 'Add a permission for an API scope this application can request.',
  },
  roles: {
    title: 'Roles',
    singular: 'role',
    headings: ['Role', 'Permissions'],
    empty: 'Create a role and choose the permissions it should include.',
  },
};
const $ = id => document.getElementById(id);
const view = {
  page: 'apps', appId: null, apps: [], permissions: [], entries: [],
  listing: null, editing: null, saving: false,
};

class ApiError extends Error {
  constructor(status) {
    super('The admin service rejected the request');
    this.status = status;
  }
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function endpoint(page, appId) {
  return page === 'apps' ? API : `${API}/${encodeURIComponent(appId)}/${page}`;
}

async function request(url, { method = 'GET', data, signal } = {}) {
  const response = await fetch(url, {
    method, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: {
      Accept: 'application/json',
      ...(data ? { 'Content-Type': 'application/json', 'X-Payne0-Request': 'dashboard' } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  if (!response.ok) throw new ApiError(response.status);
  if (method === 'GET') return response.json();
}

function validId(value) {
  return typeof value === 'string' && value.trim() === value && /^[a-z0-9_-]{1,128}$/i.test(value);
}

function validEntry(item, page, appId) {
  if (!item || !validId(item.id) || typeof item.name !== 'string' || !item.name.trim()) return false;
  if (page === 'apps') {
    return typeof item.clientId === 'string' && typeof item.resource === 'string' &&
      Array.isArray(item.redirectUris) && item.redirectUris.every(url => typeof url === 'string');
  }
  if (item.appId !== appId || (item.description != null && typeof item.description !== 'string')) return false;
  return page !== 'roles' || (Array.isArray(item.permissionIds) && item.permissionIds.every(validId));
}

async function list(page, signal, appId = null) {
  const payload = await request(endpoint(page, appId), { signal });
  const entries = payload?.items;
  if (!Array.isArray(entries) || !entries.every(item => validEntry(item, page, appId)) ||
      new Set(entries.map(item => item.id)).size !== entries.length) throw new ApiError(502);
  return entries;
}

function showState(title, detail, retry = false) {
  $('entries').replaceChildren();
  $('state-title').textContent = title;
  $('state-detail').textContent = detail || '';
  $('state-detail').hidden = !detail;
  $('retry').hidden = !retry;
  $('state').hidden = false;
}

function showScope(apps, requested) {
  $('scope').hidden = apps.length === 0;
  const placeholder = element('option', 'Select an app');
  placeholder.value = '';
  $('app-scope').replaceChildren(placeholder, ...apps.map(app => {
    const option = element('option', app.name);
    option.value = app.id;
    return option;
  }));
  view.appId = apps.some(app => app.id === requested) ? requested : null;
  $('app-scope').value = view.appId ?? '';
}

function renderCell(row, label, value) {
  const cell = element('td');
  cell.setAttribute('role', 'cell');
  if (label) cell.dataset.label = label;
  cell.append(value);
  row.append(cell);
  return cell;
}

function renderTable(entries) {
  const spec = pages[view.page];
  const table = element('table');
  table.setAttribute('role', 'table');
  table.setAttribute('aria-label', spec.title);
  const head = table.createTHead().insertRow();
  for (const label of [...spec.headings, 'Actions']) {
    const column = element('th', label);
    column.scope = 'col';
    head.append(column);
  }
  const tbody = table.createTBody();
  tbody.setAttribute('role', 'rowgroup');
  const names = new Map(view.permissions.map(permission => [permission.id, permission.name]));
  for (const item of entries) {
    const row = tbody.insertRow();
    row.setAttribute('role', 'row');
    const label = element(view.page === 'apps' ? 'button' : 'span', item.name, 'item-name');
    const name = renderCell(row, spec.headings[0], label);
    if (view.page === 'apps') {
      label.type = 'button';
      label.classList.add('app-link');
      label.setAttribute('aria-label', 'Manage ' + item.name);
      label.addEventListener('click', () => {
        view.appId = item.id;
        location.hash = 'permissions';
      });
      name.append(element('span', item.clientId, 'item-detail'));
      const urls = element('ul', undefined, 'url-list');
      for (const url of item.redirectUris) urls.append(element('li', url));
      renderCell(row, spec.headings[1], urls);
      renderCell(row, spec.headings[2], element('span', item.resource, 'muted'));
    } else if (view.page === 'roles') {
      const chips = element('div', undefined, 'chips');
      for (const id of item.permissionIds) chips.append(element('span', names.get(id) ?? 'Unavailable permission', 'chip'));
      renderCell(row, spec.headings[1], item.permissionIds.length ? chips : element('span', 'No permissions', 'muted'));
    }
    const edit = element('button', 'Edit', 'button secondary compact');
    edit.type = 'button';
    edit.setAttribute('aria-label', 'Edit ' + item.name);
    edit.addEventListener('click', () => openEditor(item, edit));
    renderCell(row, null, edit);
  }
  $('entries').replaceChildren(table);
  $('state').hidden = true;
}

async function refresh() {
  view.listing?.abort();
  const listing = new AbortController();
  view.listing = listing;
  const { signal } = listing;
  const page = view.page;
  const spec = pages[page];
  view.entries = [];
  $('create').disabled = true;
  $('refresh').disabled = true;
  $('app-scope').disabled = true;
  $('directory').setAttribute('aria-busy', 'true');
  showState(`Loading ${spec.title.toLowerCase()}…`);
  try {
    if (page === 'apps') {
      const apps = await list('apps', signal);
      signal.throwIfAborted();
      view.apps = apps;
      view.entries = apps;
    } else {
      const apps = await list('apps', signal);
      signal.throwIfAborted();
      view.apps = apps;
      showScope(apps, view.appId);
      if (!view.appId) {
        if (apps.length) showState('Select an app', 'Choose which app to manage.');
        else showState('No apps yet', 'Create an app before adding permissions or roles.');
        return;
      }
      const appId = view.appId;
      const [entries, permissions] = await Promise.all([
        list(page, signal, appId), page === 'roles' ? list('permissions', signal, appId) : [],
      ]);
      signal.throwIfAborted();
      view.entries = entries;
      view.permissions = permissions;
    }
    $('create').disabled = false;
    if (view.entries.length) renderTable(view.entries);
    else showState('No ' + spec.title.toLowerCase().replace(/^api /, '') + ' yet', spec.empty);
  } catch (error) {
    if (signal.aborted) return;
    if (error.status === 401 || error.status === 403) {
      $('scope').hidden = true;
      showState('Access denied', 'Only the Payne0 owner can manage this directory.');
    } else {
      showState('Could not load ' + spec.title.toLowerCase(), 'Check the admin connection and try again.', true);
    }
  } finally {
    if (!signal.aborted) {
      $('directory').setAttribute('aria-busy', 'false');
      $('refresh').disabled = false;
      $('app-scope').disabled = false;
    }
  }
}

function changePage(focus = false) {
  const target = location.hash.slice(1);
  view.page = Object.hasOwn(pages, target) ? target : 'apps';
  const spec = pages[view.page];
  $('page-title').textContent = spec.title;
  $('create-label').textContent = 'New ' + spec.singular;
  $('directory').setAttribute('aria-label', spec.title + ' directory');
  $('feedback').textContent = '';
  $('scope').hidden = true;
  document.title = spec.title + ' · Payne0';
  for (const link of document.querySelectorAll('[data-page]')) {
    if (link.dataset.page === view.page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (focus) $('workspace').focus();
  void refresh();
}

function field(form, name, label, value, options = {}) {
  const row = element('div', undefined, 'field');
  const title = element('label', label);
  const input = element(options.multiline ? 'textarea' : 'input');
  input.id = 'field-' + name;
  input.name = name;
  input.value = value ?? '';
  input.required = options.required ?? false;
  input.readOnly = options.readOnly ?? false;
  if (!options.multiline) input.type = options.type ?? 'text';
  if (options.maxLength) input.maxLength = options.maxLength;
  input.addEventListener('input', () => input.setCustomValidity(''));
  title.htmlFor = input.id;
  row.append(title, input);
  if (options.hint) {
    const hint = element('span', options.hint, 'hint');
    hint.id = input.id + '-hint';
    input.setAttribute('aria-describedby', hint.id);
    row.append(hint);
  }
  form.append(row);
}

function permissionField(form, selected) {
  const fieldset = element('fieldset');
  fieldset.append(element('legend', 'API permissions'));
  const choices = element('div', undefined, 'checkbox-list');
  if (!view.permissions.length) choices.append(element('p', 'This application has no API permissions yet.', 'muted'));
  for (const permission of view.permissions) {
    const label = element('label', undefined, 'checkbox');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'permissionIds';
    checkbox.value = permission.id;
    checkbox.checked = selected.includes(permission.id);
    label.append(checkbox, element('span', permission.name));
    choices.append(label);
  }
  fieldset.append(choices);
  form.append(fieldset);
}

function openEditor(item, opener) {
  const { page, appId, permissions } = view;
  if (item?.permissionIds?.some(id => !permissions.some(permission => permission.id === id))) {
    $('feedback').textContent = 'Refresh the role and permissions before editing this role.';
    return;
  }
  const spec = pages[page];
  view.editing = { page, appId, item, opener };
  const fields = $('editor-fields');
  fields.replaceChildren();
  $('editor-error').hidden = true;
  $('editor-title').textContent = (item ? 'Edit ' : 'New ') + spec.singular;
  const app = view.apps.find(entry => entry.id === appId);
  $('editor-description').hidden = page === 'apps';
  $('editor-description').textContent = page === 'apps' ? '' : app.name;
  field(fields, 'name', page === 'permissions' ? 'Permission scope' : 'Name', item?.name, {
    required: true, maxLength: page === 'permissions' ? 80 : 100,
    ...(page === 'permissions' ? { hint: 'Use a scope name such as notes.read.' } : {}),
  });
  if (page === 'apps') {
    field(fields, 'clientId', 'Client ID', item?.clientId, {
      required: true, readOnly: !!item, maxLength: 100,
      hint: item ? 'The client ID stays the same when you edit an application.' : 'Use a unique client identifier.',
    });
    field(fields, 'redirectUris', 'Allowed callback URLs', item?.redirectUris?.join('\n'), {
      required: true, multiline: true, maxLength: 4000, hint: 'Enter each exact HTTPS callback URL on its own line.',
    });
    field(fields, 'resource', 'API audience', item?.resource, {
      required: true, readOnly: !!item, type: 'url', maxLength: 512,
      hint: item ? 'The API audience stays the same when you edit an app.' : 'Enter the HTTPS resource identifier.',
    });
  } else if (page === 'roles') permissionField(fields, item?.permissionIds ?? []);
  $('editor-save').textContent = item ? 'Save changes' : 'Create ' + spec.singular;
  $('editor').showModal();
  $('field-name').focus();
}

function validate(input, accepted, message) {
  if (accepted) return true;
  input.setCustomValidity(message);
  input.reportValidity();
  return false;
}

function httpsUrl(raw, { audience = false } = {}) {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !/[#*]/.test(raw) &&
      (!audience || !raw.includes('?')) && (raw === url.href || raw === url.origin);
  } catch { return false; }
}

function editorPayload({ page, item }) {
  const form = new FormData($('editor-form'));
  const name = String(form.get('name')).trim();
  if (!validate($('field-name'), name !== '', 'Enter a name.')) return null;
  if (page === 'permissions' && !validate($('field-name'),
    /^[a-z][a-z0-9._:-]{0,79}$/.test(name) && !['openid', 'offline_access'].includes(name),
    'Enter a lowercase API scope such as notes.read. OpenID Connect scopes are reserved.')) return null;
  if (page !== 'apps') {
    const description = item?.description ?? '';
    return { name, description, ...(page === 'roles' ? { permissionIds: form.getAll('permissionIds') } : {}) };
  }
  const clientId = String(form.get('clientId')).trim();
  const redirectUris = String(form.get('redirectUris')).split(/\r?\n/).map(url => url.trim()).filter(Boolean);
  const resource = String(form.get('resource')).trim();
  if (!validate($('field-clientId'), !!clientId, 'Enter a client ID.') ||
      !validate($('field-redirectUris'), redirectUris.length > 0 && new Set(redirectUris).size === redirectUris.length &&
        redirectUris.every(url => httpsUrl(url)), 'Enter unique canonical HTTPS callback URLs without wildcards, fragments or credentials.') ||
      (!item && !validate($('field-resource'), httpsUrl(resource, { audience: true }), 'Enter a canonical HTTPS API audience without wildcards, a query or a fragment.'))) return null;
  return { name, redirectUris, ...(item ? {} : { clientId, resource }) };
}

async function saveEditor(event) {
  event.preventDefault();
  if (view.saving || !view.editing) return;
  const editing = view.editing;
  const payload = editorPayload(editing);
  if (!payload) return;
  const { page, item, appId } = editing;
  const url = endpoint(page, appId) + (item ? '/' + encodeURIComponent(item.id) : '');
  view.saving = true;
  $('editor-save').disabled = true;
  $('editor-cancel').disabled = true;
  $('editor-error').hidden = true;
  try {
    await request(url, { method: item ? 'PATCH' : 'POST', data: payload });
    $('editor').close();
    $('feedback').textContent = (item ? 'Updated ' : 'Created ') + payload.name + '.';
    await refresh();
    if (!editing.opener.isConnected || editing.opener.disabled) $('refresh').focus();
  } catch (error) {
    $('editor-error').textContent = error.status === 401 || error.status === 403
      ? 'Access denied. The change was not saved.'
      : error.status === 409
        ? 'This entry conflicts with an existing record. Review the name or client ID and try again.'
        : 'The change could not be confirmed. Refresh to check for it before retrying.';
    $('editor-error').hidden = false;
  } finally {
    view.saving = false;
    $('editor-save').disabled = false;
    $('editor-cancel').disabled = false;
  }
}

$('refresh').addEventListener('click', () => { $('feedback').textContent = ''; void refresh(); });
$('retry').addEventListener('click', () => { void refresh(); });
$('create').addEventListener('click', () => openEditor(null, $('create')));
$('app-scope').addEventListener('change', event => {
  view.appId = event.target.value;
  $('feedback').textContent = '';
  void refresh();
});
$('editor-form').addEventListener('submit', saveEditor);
$('editor-cancel').addEventListener('click', () => $('editor').close());
$('editor').addEventListener('cancel', event => { if (view.saving) event.preventDefault(); });
$('editor').addEventListener('close', () => { view.editing = null; });
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  $('workspace').focus();
});
window.addEventListener('hashchange', () => changePage(true));
changePage();
