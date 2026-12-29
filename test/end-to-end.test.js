import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-e2e-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';

const { app } = await import('../app.js');
const { FileStore } = await import('../plugins/store.js');
const { createAuth } = await import('../plugins/auth.js');

let server;
let baseUrl;
const dataDir = process.env.DATA_DIR;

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

async function login(username, password) {
  return request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
}

test('end-to-end Petstore flow persists across a storage restart', async () => {
  const loginResponse = await login('user1', 'password');
  assert.equal(loginResponse.status, 200);
  const token = await loginResponse.json();
  const authHeaders = { Authorization: `Bearer ${token}` };
  const keyHeaders = { api_key: token };

  const createPet = await request('/api/v3/pet', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/xml', Accept: 'application/xml' },
    body: `<pet>
      <name>End To End</name>
      <category><id>7</id><name>Dogs</name></category>
      <photoUrls><photoUrl>https://example.com/e2e.jpg</photoUrl></photoUrls>
      <tags><tag><id>7</id><name>e2e</name></tag></tags>
    </pet>`,
  });
  assert.equal(createPet.status, 200);
  const petXml = await createPet.text();
  const petId = /^<pet><id>(\d+)<\/id>/.exec(petXml)?.[1];
  assert.ok(petId);

  const pending = await request('/api/v3/pet/findByStatus?status=available', {
    headers: { ...authHeaders, Accept: 'application/xml' },
  });
  assert.equal(pending.status, 200);
  assert.match(await pending.text(), /<name>End To End<\/name>/);

  const upload = await request(`/api/v3/pet/${petId}/uploadImage`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/octet-stream',
      Accept: 'application/xml',
    },
    body: Buffer.from('e2e-image'),
  });
  assert.equal(upload.status, 200);
  const uploadXml = await upload.text();
  assert.match(uploadXml, /^<apiResponse><code>200<\/code><type>success<\/type>/);
  const uploadFile = /uploads\/[^/]+\/([0-9a-f-]+)/.exec(uploadXml)?.[1];
  assert.ok(uploadFile);
  assert.equal(
    await readFile(path.join(dataDir, 'uploads', petId, uploadFile), 'utf8'),
    'e2e-image',
  );

  const order = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: Number(petId), quantity: 2 }),
  });
  assert.equal(order.status, 200);
  const createdOrder = await order.json();
  assert.equal(createdOrder.status, 'placed');

  const inventory = await request('/api/v3/store/inventory', { headers: keyHeaders });
  assert.equal(inventory.status, 200);
  assert.deepEqual(await inventory.json(), { available: 2, pending: 1, sold: 1 });

  const listUsers = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify([
      { username: 'e2e1', firstName: 'E2E', password: 'first-pass' },
      { username: 'e2e2', firstName: 'Second', password: 'second-pass' },
    ]),
  });
  assert.equal(listUsers.status, 200);
  assert.equal((await listUsers.json()).username, 'e2e1');

  // Only the account owner may update it.
  const e2e1Token = await (await login('e2e1', 'first-pass')).json();
  const update = await request('/api/v3/user/e2e1', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${e2e1Token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'changed-pass', email: 'e2e1@example.com' }),
  });
  assert.equal(update.status, 200);
  assert.equal(await update.text(), '');
  assert.equal((await login('e2e1', 'first-pass')).status, 400);
  assert.equal((await login('e2e1', 'changed-pass')).status, 200);

  const fetchedUser = await request('/api/v3/user/e2e1', { headers: authHeaders });
  assert.equal(fetchedUser.status, 200);
  const fetchedJson = await fetchedUser.json();
  assert.equal(fetchedJson.email, 'e2e1@example.com');
  assert.equal('password' in fetchedJson, false);

  const fileInfo = await stat(path.join(dataDir, 'pets', `${petId}.json`));
  assert.ok(fileInfo.isFile());
  const orderInfo = await stat(path.join(dataDir, 'orders', `${createdOrder.id}.json`));
  assert.ok(orderInfo.isFile());

  // Simulate restarting against the same data directory.
  const restartedStore = new FileStore(dataDir);
  await restartedStore.init();
  assert.equal(restartedStore.seeded, false);
  assert.equal((await restartedStore.get('pets', petId)).name, 'End To End');
  // Passwords are stored as scrypt hashes, never plaintext.
  assert.match((await restartedStore.get('users', 'e2e1')).password, /^scrypt\$/);
  const restartedAuth = createAuth(restartedStore);
  assert.equal((await restartedAuth.getSession(token)).username, 'user1');
  assert.equal((await restartedAuth.verify('e2e1', 'changed-pass')).username, 'e2e1');
});

test('malformed usernames do not crash login', async () => {
  const response = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bad/name', password: 'password' }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).message, 'Invalid username/password supplied');
});
