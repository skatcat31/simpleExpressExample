import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-store-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';

const { app } = await import('../app.js');

let server;
let baseUrl;
let token;
const dataDir = process.env.DATA_DIR;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'user1', password: 'password' }),
  });
  assert.equal(login.status, 200);
  token = await login.json();
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmpRoot, { recursive: true, force: true });
});

function request(target, options = {}) {
  return fetch(`${baseUrl}${target}`, { redirect: 'manual', ...options });
}

function bearer(extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

test('inventory requires api_key and counts pets by status', async () => {
  const noAuth = await request('/api/v3/store/inventory');
  assert.equal(noAuth.status, 401);

  const bearerOnly = await request('/api/v3/store/inventory', { headers: bearer() });
  assert.equal(bearerOnly.status, 401);

  const first = await request('/api/v3/store/inventory', { headers: { api_key: token } });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await first.json(), { available: 1, pending: 1, sold: 1 });

  const added = await request('/api/v3/pet', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: 100, name: 'Counted', photoUrls: [], status: 'available' }),
  });
  assert.equal(added.status, 200);

  const second = await request('/api/v3/store/inventory', { headers: { api_key: token } });
  assert.deepEqual(await second.json(), { available: 2, pending: 1, sold: 1 });
});

test('place order assigns ids, applies defaults, and persists', async () => {
  const response = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 1, quantity: 2 }),
  });
  assert.equal(response.status, 200);
  const order = await response.json();
  assert.equal(order.id, 2);
  assert.equal(order.status, 'placed');
  assert.equal(order.complete, false);
  assert.equal(order.petId, 1);
  assert.equal(order.quantity, 2);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'orders', '2.json'), 'utf8')), order);

  const explicit = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 40,
      petId: 2,
      quantity: 1,
      shipDate: '2026-12-30T10:00:00.000Z',
      status: 'approved',
      complete: true,
    }),
  });
  assert.equal(explicit.status, 200);
  assert.deepEqual(await explicit.json(), {
    id: 40,
    petId: 2,
    quantity: 1,
    shipDate: '2026-12-30T10:00:00.000Z',
    status: 'approved',
    complete: true,
  });

  const duplicate = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 40, petId: 2 }),
  });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).message, /already exists/);

  const invalidPet = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 9999 }),
  });
  assert.equal(invalidPet.status, 400);
  assert.equal((await invalidPet.json()).message, 'Invalid petId');

  const invalidBody = await request('/api/v3/store/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'bogus' }),
  });
  assert.equal(invalidBody.status, 400);

  const noBody = await request('/api/v3/store/order', { method: 'POST' });
  assert.equal(noBody.status, 415);
});

test('place order accepts XML and responses negotiate XML', async () => {
  const response = await request('/api/v3/store/order', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/xml',
      Accept: 'application/xml',
    },
    body: `<order>
      <petId>3</petId>
      <quantity>4</quantity>
      <shipDate>2027-01-02T08:30:00.000Z</shipDate>
      <status>delivered</status>
      <complete>true</complete>
    </order>`,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/xml/);
  const xml = await response.text();
  const idMatch = /^<order><id>(\d+)<\/id>/.exec(xml);
  assert.ok(idMatch);
  assert.match(xml, /<petId>3<\/petId><quantity>4<\/quantity>/);
  assert.match(xml, /<status>delivered<\/status><complete>true<\/complete>/);

  const stored = JSON.parse(
    await readFile(path.join(dataDir, 'orders', `${idMatch[1]}.json`), 'utf8'),
  );
  assert.equal(stored.quantity, 4);
  assert.equal(stored.complete, true);
  assert.equal(stored.status, 'delivered');
});

test('get order by id returns JSON, XML, 404, and validates id', async () => {
  const json = await request('/api/v3/store/order/1');
  assert.equal(json.status, 200);
  assert.equal((await json.json()).id, 1);

  const xml = await request('/api/v3/store/order/1', {
    headers: { Accept: 'application/xml' },
  });
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type'), /^application\/xml/);
  assert.match(await xml.text(), /^<order><id>1<\/id><petId>1<\/petId>/);

  const missing = await request('/api/v3/store/order/9999');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).message, 'Order not found');

  const badId = await request('/api/v3/store/order/not-an-id');
  assert.equal(badId.status, 400);
});

test('delete order removes the record', async () => {
  const deleted = await request('/api/v3/store/order/40', { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal(await deleted.text(), '');

  const gone = await request('/api/v3/store/order/40');
  assert.equal(gone.status, 404);

  const again = await request('/api/v3/store/order/40', { method: 'DELETE' });
  assert.equal(again.status, 404);

  const badId = await request('/api/v3/store/order/nope', { method: 'DELETE' });
  assert.equal(badId.status, 400);
});
