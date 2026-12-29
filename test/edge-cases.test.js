import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-edge-'));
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

async function login(username = 'user1', password = 'password') {
  const response = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('body middleware rejects malformed JSON and XML before validation', async () => {
  const invalidJson = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"username":',
  });
  assert.equal(invalidJson.status, 400);

  const invalidXml = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml' },
    body: '<',
  });
  assert.equal(invalidXml.status, 400);
  assert.deepEqual(await invalidXml.json(), { message: 'Invalid XML body' });
});

test('OAuth pages validate inputs and escape rendered values', async () => {
  const redirectUri = `${baseUrl}/docs/oauth2-redirect.html`;
  const state = `a&b<>"'c`;

  const query = new URLSearchParams({
    response_type: 'token',
    client_id: 'swagger-ui',
    redirect_uri: redirectUri,
    state,
  });
  const form = await request(`/api/v3/oauth/authorize?${query}`);
  assert.equal(form.status, 200);
  const html = await form.text();
  assert.ok(html.includes(`value="a&amp;b&lt;&gt;&quot;&#39;c"`));

  const missingRedirect = await request('/api/v3/oauth/authorize?response_type=token');
  assert.equal(missingRedirect.status, 400);
  assert.match(await missingRedirect.text(), /Invalid redirect_uri/);

  const malformedRedirect = await request(
    `/api/v3/oauth/authorize?response_type=token&redirect_uri=${encodeURIComponent('http://[broken')}`,
  );
  assert.equal(malformedRedirect.status, 400);

  const badType = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code',
      redirect_uri: redirectUri,
      username: 'user1',
      password: 'password',
    }),
  });
  assert.equal(badType.status, 400);

  const badTypePost = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ response_type: 'code' }),
  });
  assert.equal(badTypePost.status, 400);

  const malformedPostRedirect = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'token',
      redirect_uri: 'http://[broken',
      username: 'user1',
      password: 'password',
    }),
  });
  assert.equal(malformedPostRedirect.status, 400);

  const badUsername = `script<>"&'`;
  const failedLogin = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'token',
      redirect_uri: redirectUri,
      username: badUsername,
      password: 'wrong',
    }),
  });
  assert.equal(failedLogin.status, 401);
  assert.ok((await failedLogin.text()).includes(`value="script&lt;&gt;&quot;&amp;&#39;"`));

  const success = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'token',
      redirect_uri: redirectUri,
      username: 'user1',
      password: 'password',
    }),
  });
  assert.equal(success.status, 302);
  const fragment = new URLSearchParams(success.headers.get('location').split('#')[1]);
  assert.match(fragment.get('access_token'), /^[0-9a-f]{64}$/);
  assert.equal(fragment.get('token_type'), 'Bearer');
  assert.equal(fragment.has('state'), false);
  assert.equal(fragment.has('scope'), false);
});

test('OAuth authorization errors reach the error middleware', async () => {
  const auth = app.locals.plugins.auth;
  const originalVerify = auth.verify;
  auth.verify = async () => {
    throw new Error('auth unavailable');
  };

  try {
    const response = await request('/api/v3/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'token',
        redirect_uri: `${baseUrl}/docs/oauth2-redirect.html`,
        username: 'user1',
        password: 'password',
      }),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { message: 'auth unavailable' });
  } finally {
    auth.verify = originalVerify;
  }
});

test('pet edge cases cover optional tags, status inheritance, metadata, and query-only updates', async () => {
  const token = await login();
  const authHeaders = { Authorization: `Bearer ${token}` };

  const petResponse = await request('/api/v3/pet', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'NoTags', photoUrls: [] }),
  });
  assert.equal(petResponse.status, 200);
  const pet = await petResponse.json();
  assert.equal(pet.status, 'available');

  const byTag = await request('/api/v3/pet/findByTags?tags=friendly', { headers: authHeaders });
  assert.equal(byTag.status, 200);
  assert.deepEqual((await byTag.json()).map((candidate) => candidate.id), [1]);

  const preserved = await request('/api/v3/pet', {
    method: 'PUT',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 1, name: 'Preserved Status', photoUrls: [] }),
  });
  assert.equal(preserved.status, 200);
  assert.equal((await preserved.json()).status, 'available');

  const noIdStorePet = { id: 10, name: 'No Status', photoUrls: [] };
  await app.locals.plugins.store.put('pets', '10', noIdStorePet);
  const inherited = await request('/api/v3/pet', {
    method: 'PUT',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 10, name: 'Still No Status', photoUrls: [] }),
  });
  assert.equal(inherited.status, 200);
  assert.equal('status' in (await inherited.json()), false);

  const upload = await request('/api/v3/pet/1/uploadImage', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('without-metadata'),
  });
  assert.equal(upload.status, 200);
  const uploadBody = await upload.json();
  assert.match(uploadBody.message, /^File uploaded: uploads\/1\/[0-9a-f-]+$/);
  assert.doesNotMatch(uploadBody.message, /\(/);

  const statusOnly = await request('/api/v3/pet/2?status=sold', { method: 'POST', headers: authHeaders });
  assert.equal(statusOnly.status, 200);
  assert.equal((await statusOnly.json()).status, 'sold');

  const neither = await request('/api/v3/pet/2', { method: 'POST', headers: authHeaders });
  assert.equal(neither.status, 200);
  assert.equal((await neither.json()).status, 'sold');
});

test('inventory ignores non-string statuses and accepts unknown statuses', async () => {
  const token = await login();
  const store = app.locals.plugins.store;
  await store.put('pets', '100', { id: 100, name: 'No Status', photoUrls: [] });
  await store.put('pets', '101', {
    id: 101,
    name: 'Unknown Status',
    photoUrls: [],
    status: 'reserved',
  });

  const inventory = await request('/api/v3/store/inventory', { headers: { api_key: token } });
  assert.equal(inventory.status, 200);
  const counts = await inventory.json();
  assert.equal(counts.available, 2);
  assert.equal(counts.sold, 2);
  assert.equal(counts.reserved, 1);
  assert.equal(Object.hasOwn(counts, 100), false);
});

test('orders can be placed without petId', async () => {
  const response = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quantity: 3 }),
  });
  assert.equal(response.status, 200);
  const order = await response.json();
  assert.equal(order.quantity, 3);
  assert.equal(order.status, 'placed');
  assert.equal(order.complete, false);
  assert.equal(order.petId, undefined);
});

test('logout accepts api_key tokens and ignores invalid authorization schemes', async () => {
  const token = await login();

  const apiKeyLogout = await request('/api/v3/user/logout', { headers: { api_key: token } });
  assert.equal(apiKeyLogout.status, 200);
  const revoked = await request('/api/v3/store/inventory', { headers: { api_key: token } });
  assert.equal(revoked.status, 401);

  const invalidScheme = await request('/api/v3/user/logout', {
    headers: { Authorization: 'Basic dXNlcjpwYXNz' },
  });
  assert.equal(invalidScheme.status, 200);
});

test('auth helpers tolerate empty and malformed tokens', async () => {
  const auth = app.locals.plugins.auth;
  assert.equal(await auth.getSession(''), undefined);
  assert.equal(await auth.getSession('bad/name'), undefined);
  assert.equal(await auth.revoke(''), false);
  assert.equal(await auth.revoke('bad/name'), false);
});
