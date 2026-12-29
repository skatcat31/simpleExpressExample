import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-security-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';

const { app } = await import('../app.js');

let server;
let baseUrl;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmpRoot, { recursive: true, force: true });
});

function request(target, options = {}) {
  return fetch(`${baseUrl}${target}`, { redirect: 'manual', ...options });
}

function login(payload) {
  return request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

test('responses carry hardening headers and hide the framework banner', async () => {
  const response = await request('/openapi.json');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(response.headers.get('x-powered-by'), null);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);

  // API responses carry them too.
  const token = await (await login({ username: 'user1', password: 'password' })).json();
  const api = await request('/api/v3/pet/findByStatus?status=available', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(api.status, 200);
  assert.equal(api.headers.get('x-content-type-options'), 'nosniff');
});

test('sessions honor least-privilege scopes', async () => {
  const readOnlyResponse = await login({ username: 'user1', password: 'password', scope: 'read:pets' });
  assert.equal(readOnlyResponse.status, 200);
  const readOnly = await readOnlyResponse.json();

  // Reads work with a read-only token.
  const reads = await request('/api/v3/pet/findByStatus?status=available', {
    headers: { Authorization: `Bearer ${readOnly}` },
  });
  assert.equal(reads.status, 200);

  // Writes are rejected with 403 and a stable message.
  const create = await request('/api/v3/pet', {
    method: 'POST',
    headers: { Authorization: `Bearer ${readOnly}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Scope Probe', photoUrls: [] }),
  });
  assert.equal(create.status, 403);
  assert.match((await create.json()).message, /Insufficient scope/);

  const update = await request('/api/v3/pet/1?status=sold', {
    method: 'POST',
    headers: { Authorization: `Bearer ${readOnly}` },
  });
  assert.equal(update.status, 403);

  const upload = await request('/api/v3/pet/1/uploadImage', {
    method: 'POST',
    headers: { Authorization: `Bearer ${readOnly}`, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('nope'),
  });
  assert.equal(upload.status, 403);

  // A full-scope token can write.
  const full = await (await login({ username: 'user1', password: 'password' })).json();
  const created = await request('/api/v3/pet', {
    method: 'POST',
    headers: { Authorization: `Bearer ${full}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Full Scope', photoUrls: [] }),
  });
  assert.equal(created.status, 200);

  // The api_key scheme stays scope-free for reads on GET /pet/{petId}.
  const byKey = await request('/api/v3/pet/1', { headers: { api_key: readOnly } });
  assert.equal(byKey.status, 200);
});

test('login rejects unknown scopes and validates scope subsets', async () => {
  const unknown = await login({ username: 'user1', password: 'password', scope: 'admin:everything' });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).message, /Invalid scope/);

  const malformed = await login({ username: 'user1', password: 'password', scope: 'read:pets nope' });
  assert.equal(malformed.status, 400);

  // A write-only token cannot read but can write.
  const writeOnly = await (
    await login({ username: 'theUser', password: '12345', scope: 'write:pets' })
  ).json();
  const read = await request('/api/v3/pet/findByStatus?status=available', {
    headers: { Authorization: `Bearer ${writeOnly}` },
  });
  assert.equal(read.status, 403);

  const write = await request('/api/v3/pet/1?status=sold', {
    method: 'POST',
    headers: { Authorization: `Bearer ${writeOnly}` },
  });
  assert.equal(write.status, 200);
  assert.equal((await write.json()).status, 'sold');

  // Omitted scope grants everything known.
  const allScopes = await (
    await login({ username: 'theUser', password: '12345' })
  ).json();
  const readAll = await request('/api/v3/pet/findByStatus?status=sold', {
    headers: { Authorization: `Bearer ${allScopes}` },
  });
  assert.equal(readAll.status, 200);
});

test('user responses never carry secrets or delete markers', async () => {
  const token = await (await login({ username: 'user1', password: 'password' })).json();
  const headers = { Authorization: `Bearer ${token}` };

  const json = await request('/api/v3/user/user1', { headers });
  assert.equal(json.status, 200);
  const user = await json.json();
  assert.equal('password' in user, false);
  assert.equal('deleted' in user, false);
  assert.equal('deletedAt' in user, false);
  assert.deepEqual(Object.keys(user).sort(), ['email', 'firstName', 'id', 'lastName', 'phone', 'userStatus', 'username']);

  const xml = await request('/api/v3/user/user1', { headers: { ...headers, Accept: 'application/xml' } });
  const xmlText = await xml.text();
  assert.equal(xmlText.includes('password'), false);
  assert.equal(xmlText.includes('deleted'), false);
});