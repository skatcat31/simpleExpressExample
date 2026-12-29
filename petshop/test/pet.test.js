import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-pets-'));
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

test('pet endpoints require a token', async () => {
  const noAuth = await request('/api/v3/pet/1');
  assert.equal(noAuth.status, 401);

  const byApiKey = await request('/api/v3/pet/1', { headers: { api_key: token } });
  assert.equal(byApiKey.status, 200);
  assert.equal((await byApiKey.json()).name, 'doggie');
});

test('get pet by id returns JSON, XML, 404, and validates id', async () => {
  const json = await request('/api/v3/pet/1', { headers: bearer() });
  assert.equal(json.status, 200);
  assert.match(json.headers.get('content-type'), /^application\/json/);
  const pet = await json.json();
  assert.equal(pet.id, 1);
  assert.equal(pet.name, 'doggie');
  assert.deepEqual(pet.photoUrls, ['https://example.com/photos/doggie.jpg']);

  const xml = await request('/api/v3/pet/1', {
    headers: bearer({ Accept: 'application/xml' }),
  });
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type'), /^application\/xml/);
  const xmlBody = await xml.text();
  assert.match(xmlBody, /^<pet><id>1<\/id><name>doggie<\/name>/);
  assert.match(xmlBody, /<photoUrls><photoUrl>https:\/\/example\.com\/photos\/doggie\.jpg<\/photoUrl><\/photoUrls>/);

  const missing = await request('/api/v3/pet/99999', { headers: bearer() });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { message: 'Pet not found' });

  const missingXml = await request('/api/v3/pet/99999', {
    headers: bearer({ Accept: 'application/xml' }),
  });
  assert.equal(missingXml.status, 404);
  assert.match(await missingXml.text(), /<error><message>Pet not found<\/message><\/error>/);

  const badId = await request('/api/v3/pet/not-a-number', { headers: bearer() });
  assert.equal(badId.status, 400);
});

test('find pets by status and tags', async () => {
  const available = await request('/api/v3/pet/findByStatus?status=available', {
    headers: bearer(),
  });
  assert.equal(available.status, 200);
  const availablePets = await available.json();
  assert.ok(availablePets.some((pet) => pet.id === 1));
  assert.ok(availablePets.every((pet) => pet.status === 'available'));

  const xml = await request('/api/v3/pet/findByStatus?status=pending', {
    headers: bearer({ Accept: 'application/xml' }),
  });
  assert.equal(xml.status, 200);
  const xmlBody = await xml.text();
  assert.match(xmlBody, /^<pets><pet>/);
  assert.match(xmlBody, /<name>Whiskers<\/name>/);

  const invalidStatus = await request('/api/v3/pet/findByStatus?status=nope', {
    headers: bearer(),
  });
  assert.equal(invalidStatus.status, 400);

  const missingStatus = await request('/api/v3/pet/findByStatus', { headers: bearer() });
  assert.equal(missingStatus.status, 200);
  assert.ok((await missingStatus.json()).every((pet) => pet.status === 'available'));

  const byTag = await request('/api/v3/pet/findByTags?tags=friendly', { headers: bearer() });
  assert.equal(byTag.status, 200);
  assert.deepEqual(
    (await byTag.json()).map((pet) => pet.id),
    [1],
  );

  const byTags = await request('/api/v3/pet/findByTags?tags=friendly&tags=indoor', {
    headers: bearer(),
  });
  assert.equal(byTags.status, 200);
  const ids = (await byTags.json()).map((pet) => pet.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [1, 2]);

  const noTags = await request('/api/v3/pet/findByTags', { headers: bearer() });
  assert.equal(noTags.status, 400);
});

test('add pet assigns ids, persists records, defaults status, and rejects duplicates', async () => {
  const response = await request('/api/v3/pet', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'Rex',
      category: { id: 9, name: 'Dogs' },
      photoUrls: ['https://example.com/rex.jpg'],
      tags: [{ id: 1, name: 'friendly' }],
    }),
  });
  assert.equal(response.status, 200);
  const pet = await response.json();
  assert.equal(pet.id, 4);
  assert.equal(pet.status, 'available');
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'pets', '4.json'), 'utf8')), pet);

  const withId = await request('/api/v3/pet', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      id: 50,
      name: 'Custom ID',
      photoUrls: [],
      status: 'pending',
    }),
  });
  assert.equal(withId.status, 200);
  assert.equal((await withId.json()).id, 50);

  const duplicate = await request('/api/v3/pet', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: 50, name: 'Again', photoUrls: [] }),
  });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).message, /already exists/);
});

test('add pet accepts XML and enforces the schema', async () => {
  const xmlResponse = await request('/api/v3/pet', {
    method: 'POST',
    headers: bearer({
      'Content-Type': 'application/xml',
      Accept: 'application/xml',
    }),
    body: `<pet>
      <name>XML Rex</name>
      <category><id>4</id><name>Cats</name></category>
      <photoUrls><photoUrl>https://example.com/xml-rex.jpg</photoUrl></photoUrls>
      <tags><tag><id>5</id><name>calm</name></tag></tags>
      <status>pending</status>
    </pet>`,
  });
  assert.equal(xmlResponse.status, 200);
  assert.match(xmlResponse.headers.get('content-type'), /^application\/xml/);
  const xml = await xmlResponse.text();
  const idMatch = /^<pet><id>(\d+)<\/id><name>XML Rex<\/name>/.exec(xml);
  assert.ok(idMatch);
  assert.match(xml, /<tags><tag><id>5<\/id><name>calm<\/name><\/tag><\/tags>/);

  const stored = JSON.parse(
    await readFile(path.join(dataDir, 'pets', `${idMatch[1]}.json`), 'utf8'),
  );
  assert.equal(stored.name, 'XML Rex');
  assert.equal(stored.category.id, 4);

  const invalid = await request('/api/v3/pet', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name: 'No Photos' }),
  });
  assert.equal(invalid.status, 400);
  assert.ok(Array.isArray((await invalid.json()).errors));
});

test('update pet replaces a record and reports invalid or missing ids', async () => {
  const response = await request('/api/v3/pet', {
    method: 'PUT',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      id: 1,
      name: 'doggie updated',
      category: { id: 1, name: 'Dogs' },
      photoUrls: ['https://example.com/doggie-new.jpg'],
      tags: [{ id: 1, name: 'friendly' }],
      status: 'pending',
    }),
  });
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.equal(updated.name, 'doggie updated');
  assert.equal(updated.status, 'pending');

  const fetched = await request('/api/v3/pet/1', { headers: bearer() });
  assert.equal((await fetched.json()).name, 'doggie updated');

  const missingId = await request('/api/v3/pet', {
    method: 'PUT',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name: 'No Id', photoUrls: [] }),
  });
  assert.equal(missingId.status, 400);
  assert.equal((await missingId.json()).message, 'Invalid ID supplied');

  const notFound = await request('/api/v3/pet', {
    method: 'PUT',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: 9999, name: 'Ghost', photoUrls: [] }),
  });
  assert.equal(notFound.status, 404);

  const invalid = await request('/api/v3/pet', {
    method: 'PUT',
    headers: bearer({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: 1, name: 'Broken' }),
  });
  assert.equal(invalid.status, 400);
});

test('update pet with form query params', async () => {
  const response = await request('/api/v3/pet/2?name=Whiskers%20II&status=sold', {
    method: 'POST',
    headers: bearer(),
  });
  assert.equal(response.status, 200);
  const updated = await response.json();
  assert.equal(updated.name, 'Whiskers II');
  assert.equal(updated.status, 'sold');

  const badStatus = await request('/api/v3/pet/2?status=lost', {
    method: 'POST',
    headers: bearer(),
  });
  assert.equal(badStatus.status, 400);

  const missing = await request('/api/v3/pet/9999?name=Ghost', {
    method: 'POST',
    headers: bearer(),
  });
  assert.equal(missing.status, 404);
});

test('delete pet returns 200 or 404', async () => {
  const deleted = await request('/api/v3/pet/50', {
    method: 'DELETE',
    headers: bearer(),
  });
  assert.equal(deleted.status, 200);
  assert.equal(await deleted.text(), '');

  const gone = await request('/api/v3/pet/50', { headers: bearer() });
  assert.equal(gone.status, 404);

  const again = await request('/api/v3/pet/50', {
    method: 'DELETE',
    headers: bearer(),
  });
  assert.equal(again.status, 404);
});

test('upload image accepts binary bodies and stores files', async () => {
  const response = await request('/api/v3/pet/3/uploadImage?additionalMetadata=demo', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/octet-stream' }),
    body: Buffer.from('fake-image-bytes'),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.code, 200);
  assert.equal(body.type, 'success');
  assert.match(body.message, /^File uploaded: uploads\/3\/[0-9a-f-]+ \(demo\)$/);

  const match = /uploads\/3\/([0-9a-f-]+)/.exec(body.message);
  assert.ok(match);
  const savedPath = path.join(dataDir, 'uploads', '3', match[1]);
  const info = await stat(savedPath);
  assert.ok(info.isFile());
  assert.equal(await readFile(savedPath, 'utf8'), 'fake-image-bytes');

  const missingPet = await request('/api/v3/pet/9999/uploadImage', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/octet-stream' }),
    body: Buffer.from('bytes'),
  });
  assert.equal(missingPet.status, 404);

  const noFile = await request('/api/v3/pet/3/uploadImage', {
    method: 'POST',
    headers: bearer({ 'Content-Type': 'application/octet-stream' }),
    body: '',
  });
  assert.equal(noFile.status, 400);
  assert.equal((await noFile.json()).message, 'No file uploaded');
});
