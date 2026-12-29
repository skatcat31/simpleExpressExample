import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-auth-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';

const { app } = await import('../app.js');
const { parseXmlBody, serializeXml } = await import('../plugins/respond.js');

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

test('XML helper parses and serializes Pet payloads', () => {
  const pet = parseXmlBody(`<pet>
    <id>7</id>
    <name>doggie</name>
    <category><id>1</id><name>Dogs</name></category>
    <photoUrls><photoUrl>https://a.test/1.jpg</photoUrl><photoUrl>https://a.test/2.jpg</photoUrl></photoUrls>
    <tags><tag><id>2</id><name>friendly</name></tag></tags>
    <status>available</status>
  </pet>`);
  assert.equal(pet.id, 7);
  assert.equal(pet.category.id, 1);
  assert.deepEqual(pet.photoUrls, ['https://a.test/1.jpg', 'https://a.test/2.jpg']);
  assert.deepEqual(pet.tags, [{ id: 2, name: 'friendly' }]);

  const xml = serializeXml(
    {
      id: 7,
      name: 'doggie & friends',
      photoUrls: ['https://a.test/1.jpg'],
      tags: [{ id: 2, name: 'friendly' }],
      status: 'available',
    },
    'Pet',
  );
  assert.match(xml, /^<pet>/);
  assert.match(xml, /<name>doggie &amp; friends<\/name>/);
  assert.match(xml, /<photoUrls><photoUrl>https:\/\/a\.test\/1\.jpg<\/photoUrl><\/photoUrls>/);
});

test('login issues JSON and XML tokens with spec headers', async () => {
  const jsonResponse = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'user1', password: 'password' }),
  });
  assert.equal(jsonResponse.status, 200);
  assert.match(jsonResponse.headers.get('content-type'), /^application\/json/);
  assert.equal(jsonResponse.headers.get('x-rate-limit'), '1000');
  const expires = jsonResponse.headers.get('x-expires-after');
  assert.ok(!Number.isNaN(Date.parse(expires)));
  const token = await jsonResponse.json();
  assert.match(token, /^[0-9a-f]{64}$/);

  const xmlResponse = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/xml' },
    body: JSON.stringify({ username: 'theUser', password: '12345' }),
  });
  assert.equal(xmlResponse.status, 200);
  assert.match(xmlResponse.headers.get('content-type'), /^application\/xml/);
  assert.match(await xmlResponse.text(), /^<string>[0-9a-f]{64}<\/string>$/);
});

test('login failures return JSON or XML based on Accept', async () => {
  const jsonResponse = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'user1', password: 'wrong' }),
  });
  assert.equal(jsonResponse.status, 400);
  assert.deepEqual(await jsonResponse.json(), { message: 'Invalid username/password supplied' });

  const xmlResponse = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/xml' },
    body: JSON.stringify({ username: 'user1', password: 'wrong' }),
  });
  assert.equal(xmlResponse.status, 400);
  assert.match(xmlResponse.headers.get('content-type'), /^application\/xml/);
  assert.match(await xmlResponse.text(), /<error><message>Invalid username\/password supplied<\/message><\/error>/);

  // A POST without a content type is rejected by the body middleware...
  const noContentType = await request('/api/v3/user/login', { method: 'POST' });
  assert.equal(noContentType.status, 415);

  // ...and an empty JSON body fails spec validation.
  const missing = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);

  const legacyGet = await request('/api/v3/user/login?username=user1&password=password');
  assert.equal(legacyGet.status, 405);
});

test('security handlers enforce api_key and bearer tokens', async () => {
  const noKey = await request('/api/v3/store/inventory');
  assert.equal(noKey.status, 401);

  const badKey = await request('/api/v3/store/inventory', {
    headers: { api_key: 'definitely-not-a-token' },
  });
  assert.equal(badKey.status, 401);
  assert.match((await badKey.json()).message, /Invalid or missing api_key/);

  const noBearer = await request('/api/v3/pet', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'NoAuth', photoUrls: [] }),
  });
  assert.equal(noBearer.status, 401);

  const token = await login();
  const withKey = await request('/api/v3/store/inventory', {
    headers: { api_key: token },
  });
  // Passing security gets us past 401 whether or not the store route is mounted yet.
  assert.notEqual(withKey.status, 401);
  assert.ok([200, 404].includes(withKey.status));
});

test('request validation runs after auth and supports JSON and XML bodies', async () => {
  const token = await login();
  const authHeaders = { Authorization: `Bearer ${token}` };

  const invalidJson = await request('/api/v3/pet', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Missing photoUrls' }),
  });
  assert.equal(invalidJson.status, 400);
  const invalidPayload = await invalidJson.json();
  assert.match(invalidPayload.message, /photoUrls/);
  assert.ok(Array.isArray(invalidPayload.errors));

  const invalidXml = await request('/api/v3/pet', {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/xml',
      Accept: 'application/xml',
    },
    body: '<pet><name>Missing photoUrls</name></pet>',
  });
  assert.equal(invalidXml.status, 400);
  assert.match(invalidXml.headers.get('content-type'), /^application\/xml/);
  assert.match(await invalidXml.text(), /<error>/);

  const validXml = await request('/api/v3/pet', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/xml' },
    body:
      '<pet><name>XML Pet</name><photoUrls><photoUrl>https://a.test/x.jpg</photoUrl></photoUrls></pet>',
  });
  // A valid XML request passes validation and reaches the Pet route.
  assert.equal(validXml.status, 200);

  const malformedXml = await request('/api/v3/pet', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/xml' },
    body: '<pet><name>broken',
  });
  assert.equal(malformedXml.status, 400);
});

test('logout revokes the presented session token', async () => {
  const token = await login();
  const logout = await request('/api/v3/user/logout', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(logout.status, 200);
  assert.equal(await logout.text(), '');

  const revoked = await request('/api/v3/store/inventory', {
    headers: { api_key: token },
  });
  assert.equal(revoked.status, 401);

  const anonymousLogout = await request('/api/v3/user/logout');
  assert.equal(anonymousLogout.status, 200);
  assert.equal(await anonymousLogout.text(), '');
});

test('OAuth implicit login page issues redirect tokens for Swagger UI', async () => {
  const redirectUri = `${baseUrl}/docs/oauth2-redirect.html`;
  const authUrl =
    `/api/v3/oauth/authorize?response_type=token&client_id=swagger-ui` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}&state=abc123&scope=${encodeURIComponent('read:pets write:pets')}`;

  const form = await request(authUrl);
  assert.equal(form.status, 200);
  assert.match(form.headers.get('content-type'), /^text\/html/);
  const html = await form.text();
  assert.match(html, /<form method="post" action="\/api\/v3\/oauth\/authorize">/);
  assert.match(html, /name="redirect_uri"/);

  const body = new URLSearchParams({
    response_type: 'token',
    client_id: 'swagger-ui',
    redirect_uri: redirectUri,
    state: 'abc123',
    scope: 'read:pets write:pets',
    username: 'user1',
    password: 'password',
  });
  const submit = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  assert.equal(submit.status, 302);
  const location = submit.headers.get('location');
  assert.ok(location.startsWith(`${redirectUri}#`));
  const fragment = new URLSearchParams(location.split('#')[1]);
  assert.equal(fragment.get('token_type'), 'Bearer');
  assert.equal(fragment.get('state'), 'abc123');
  assert.equal(fragment.get('expires_in'), '3600');
  const token = fragment.get('access_token');
  assert.match(token, /^[0-9a-f]{64}$/);

  const passedSecurity = await request('/api/v3/store/inventory', {
    headers: { api_key: token },
  });
  assert.equal(passedSecurity.status, 200);

  const badLogin = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(body), password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);
  assert.match(await badLogin.text(), /Invalid username\/password supplied/);

  const badRedirect = await request(
    `/api/v3/oauth/authorize?response_type=token&redirect_uri=${encodeURIComponent('https://evil.test/cb')}`,
  );
  assert.equal(badRedirect.status, 400);

  const badType = await request(
    `/api/v3/oauth/authorize?response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}`,
  );
  assert.equal(badType.status, 400);
});

test('Swagger UI and spec are served outside validation', async () => {
  const redirect = await request('/docs');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/docs/');

  const docs = await request('/docs/');
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get('content-type'), /^text\/html/);
  assert.match(await docs.text(), /Swagger UI/);

  const asset = await request('/docs/swagger-ui.css');
  assert.equal(asset.status, 200);

  const oauthRedirect = await request('/docs/oauth2-redirect.html');
  assert.equal(oauthRedirect.status, 200);

  const specResponse = await request('/openapi.json');
  assert.equal(specResponse.status, 200);
  const servedSpec = await specResponse.json();
  assert.equal(
    servedSpec.components.securitySchemes.petstore_auth.flows.implicit.authorizationUrl,
    `${baseUrl}/api/v3/oauth/authorize`,
  );
  assert.equal(servedSpec.paths['/pet'].post.operationId, 'addPet');
});

test('unknown routes return negotiable 404 errors', async () => {
  const jsonResponse = await request('/not-a-real-route');
  assert.equal(jsonResponse.status, 404);
  assert.match(jsonResponse.headers.get('content-type'), /^application\/json/);
  assert.match((await jsonResponse.json()).message, /Not found/);

  const xmlResponse = await request('/not-a-real-route', {
    headers: { Accept: 'application/xml' },
  });
  assert.equal(xmlResponse.status, 404);
  assert.match(xmlResponse.headers.get('content-type'), /^application\/xml/);
  assert.match(await xmlResponse.text(), /<error><message>/);
});
