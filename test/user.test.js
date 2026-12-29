import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-users-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';

const { app } = await import('../app.js');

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

async function tokenFor(username, password) {
  const response = await login(username, password);
  assert.equal(response.status, 200);
  return response.json();
}

async function bearer(username, password) {
  return tokenFor(username, password);
}

test('create user stores a hashed password and returns a sanitized record', async () => {
  const response = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'newuser',
      firstName: 'New',
      lastName: 'User',
      email: 'new@example.com',
      password: 'secret123',
      phone: '555-0101',
      userStatus: 1,
      id: 999,
      deleted: true,
    }),
  });
  assert.equal(response.status, 200);
  const user = await response.json();
  assert.equal(user.id, 3);
  assert.equal(user.username, 'newuser');
  assert.equal(user.email, 'new@example.com');
  assert.equal('password' in user, false);
  assert.equal('deleted' in user, false);

  const stored = JSON.parse(await readFile(path.join(dataDir, 'users', 'newuser.json'), 'utf8'));
  assert.equal(stored.id, 3);
  assert.match(stored.password, /^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+$/);
  assert.equal('deleted' in stored, false);

  const duplicate = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newuser', password: 'secret123' }),
  });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).message, /already exists/);

  const invalid = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'No Username', password: 'secret123' }),
  });
  assert.equal(invalid.status, 400);
  // The spec validator rejects the missing username before the handler runs.
  assert.match((await invalid.json()).message, /username/);

  // Usernames that pass the schema but are unsafe as storage keys are
  // rejected by the handler itself.
  const unsafe = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bad/name', password: 'secret123' }),
  });
  assert.equal(unsafe.status, 400);
  assert.equal((await unsafe.json()).message, 'Invalid username supplied');

  const weak = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'weakpass', password: 'short' }),
  });
  assert.equal(weak.status, 400);

  const missing = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'nopass' }),
  });
  assert.equal(missing.status, 400);
});

test('create user accepts XML and urlencoded bodies', async () => {
  const xml = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml', Accept: 'application/xml' },
    body: `<user>
      <id>10</id>
      <username>xmluser</username>
      <firstName>XML</firstName>
      <password>xmlpass123</password>
      <userStatus>2</userStatus>
    </user>`,
  });
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type'), /^application\/xml/);
  const xmlBody = await xml.text();
  // Client-supplied ids are ignored; the server assigns the next id (4).
  assert.match(xmlBody, /^<user><id>4<\/id><username>xmluser<\/username>/);
  assert.match(xmlBody, /<userStatus>2<\/userStatus><\/user>$/);
  assert.equal(xmlBody.includes('password'), false);

  const stored = JSON.parse(await readFile(path.join(dataDir, 'users', 'xmluser.json'), 'utf8'));
  assert.equal(stored.id, 4);
  assert.match(stored.password, /^scrypt\$/);
  assert.equal(stored.userStatus, 2);

  const form = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'formuser', password: 'formpass123', userStatus: '3' }),
  });
  assert.equal(form.status, 200);
  const formUser = await form.json();
  assert.equal(formUser.id, 5);
  assert.equal(formUser.userStatus, 3);
  assert.equal(formUser.username, 'formuser');
  assert.equal('password' in formUser, false);
});

test('createWithList requires auth, hashes passwords, and ignores client ids', async () => {
  const unauthenticated = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ username: 'list1', password: 'listpass1' }]),
  });
  assert.equal(unauthenticated.status, 401);

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${await bearer('user1', 'password')}`,
  };
  const response = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers,
    body: JSON.stringify([
      { username: 'list1', firstName: 'One', password: 'listpass1' },
      { username: 'list2', firstName: 'Two', id: 20, password: 'listpass2' },
    ]),
  });
  assert.equal(response.status, 200);
  const first = await response.json();
  assert.equal(first.username, 'list1');
  assert.equal(first.id, 6);
  assert.equal('password' in first, false);

  const second = JSON.parse(await readFile(path.join(dataDir, 'users', 'list2.json'), 'utf8'));
  assert.equal(second.id, 7);
  assert.match(second.password, /^scrypt\$/);

  const duplicate = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers,
    body: JSON.stringify([{ username: 'list3', password: 'listpass3' }, { username: 'list1', password: 'listpass3' }]),
  });
  assert.equal(duplicate.status, 400);

  const repeated = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers,
    body: JSON.stringify([{ username: 'same', password: 'listpass3' }, { username: 'same', password: 'listpass3' }]),
  });
  assert.equal(repeated.status, 400);

  const empty = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers,
    body: JSON.stringify([]),
  });
  assert.equal(empty.status, 400);

  const missingName = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers,
    body: JSON.stringify([{ firstName: 'No Name', password: 'listpass3' }]),
  });
  assert.equal(missingName.status, 400);
});

test('get user requires auth, hides secrets, and 404s', async () => {
  const anonymous = await request('/api/v3/user/user1');
  assert.equal(anonymous.status, 401);

  const headers = { Authorization: `Bearer ${await bearer('user1', 'password')}` };
  const json = await request('/api/v3/user/user1', { headers });
  assert.equal(json.status, 200);
  const user = await json.json();
  assert.equal(user.username, 'user1');
  assert.equal('password' in user, false);

  // Any authenticated user may read another profile (but never modify it).
  const otherToken = await tokenFor('newuser', 'secret123');
  const other = await request('/api/v3/user/user1', {
    headers: { Authorization: `Bearer ${otherToken}` },
  });
  assert.equal(other.status, 200);
  assert.equal((await other.json()).username, 'user1');

  const xml = await request('/api/v3/user/theUser', {
    headers: { ...headers, Accept: 'application/xml' },
  });
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type'), /^application\/xml/);
  const xmlText = await xml.text();
  assert.match(xmlText, /^<user><id>2<\/id><username>theUser<\/username>/);
  assert.equal(xmlText.includes('password'), false);

  const missing = await request('/api/v3/user/does-not-exist', { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).message, 'User not found');
});

test('update user is owner-only, allowlisted, and re-hashes passwords', async () => {
  const userHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${await bearer('newuser', 'secret123')}`,
  };

  const response = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: userHeaders,
    body: JSON.stringify({
      firstName: 'Updated',
      email: 'updated@example.com',
      password: 'newpass123',
      username: 'hijack',
      id: 42,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');

  const fetched = await request('/api/v3/user/newuser', { headers: userHeaders });
  const user = await fetched.json();
  assert.equal(user.username, 'newuser');
  assert.equal(user.id, 3);
  assert.equal(user.firstName, 'Updated');
  assert.equal(user.lastName, 'User');
  assert.equal('password' in user, false);

  const stored = JSON.parse(await readFile(path.join(dataDir, 'users', 'newuser.json'), 'utf8'));
  assert.match(stored.password, /^scrypt\$/);
  assert.notEqual(stored.password, 'newpass123');

  const xmlUpdate = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: { ...userHeaders, 'Content-Type': 'application/xml' },
    body: '<user><firstName>XML Updated</firstName></user>',
  });
  assert.equal(xmlUpdate.status, 200);
  const refetched = await request('/api/v3/user/newuser', { headers: userHeaders });
  assert.equal((await refetched.json()).firstName, 'XML Updated');

  // Another authenticated user cannot modify this account.
  const otherHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${await bearer('user1', 'password')}`,
  };
  const crossUser = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: otherHeaders,
    body: JSON.stringify({ firstName: 'Nope' }),
  });
  assert.equal(crossUser.status, 404);
  assert.equal((await crossUser.json()).message, 'User not found');

  const crossDelete = await request('/api/v3/user/newuser', { method: 'DELETE', headers: otherHeaders });
  assert.equal(crossDelete.status, 404);
  // The account survived the attempted cross-user delete.
  const stillThere = await request('/api/v3/user/newuser', { headers: userHeaders });
  assert.equal(stillThere.status, 200);

  const missing = await request('/api/v3/user/nobody', {
    method: 'PUT',
    headers: userHeaders,
    body: JSON.stringify({ firstName: 'No One' }),
  });
  assert.equal(missing.status, 404);

  const invalid = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: userHeaders,
    body: JSON.stringify({ userStatus: 'not-a-number' }),
  });
  assert.equal(invalid.status, 400);

  const weakPassword = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: userHeaders,
    body: JSON.stringify({ password: 'short' }),
  });
  assert.equal(weakPassword.status, 400);
});

test('created and updated users can log in with POST', async () => {
  const oldPassword = await login('newuser', 'secret123');
  assert.equal(oldPassword.status, 400);
  const newPassword = await login('newuser', 'newpass123');
  assert.equal(newPassword.status, 200);
  assert.match(await newPassword.json(), /^[0-9a-f]{64}$/);
  assert.ok(newPassword.headers.get('x-expires-after'));
});

test('delete user soft-deletes: record stays, account disappears, sessions die', async () => {
  const userToken = await tokenFor('newuser', 'newpass123');
  const headers = { Authorization: `Bearer ${userToken}` };
  const otherHeaders = { Authorization: `Bearer ${await tokenFor('user1', 'password')}` };

  const deleted = await request('/api/v3/user/newuser', { method: 'DELETE', headers });
  assert.equal(deleted.status, 200);
  assert.equal(await deleted.text(), '');

  // The record stays on disk, marked as deleted.
  const stored = JSON.parse(await readFile(path.join(dataDir, 'users', 'newuser.json'), 'utf8'));
  assert.equal(stored.deleted, true);
  assert.ok(Date.parse(stored.deletedAt));

  // The account's own sessions were revoked immediately.
  const gone = await request('/api/v3/user/newuser', { headers });
  assert.equal(gone.status, 401);
  const inventory = await request('/api/v3/store/inventory', { headers: { api_key: userToken } });
  assert.equal(inventory.status, 401);

  // For every other authenticated user the account is simply gone: 404,
  // identical to a username that never existed.
  const byOther = await request('/api/v3/user/newuser', { headers: otherHeaders });
  assert.equal(byOther.status, 404);
  assert.equal((await byOther.json()).message, 'User not found');

  const deleteAgain = await request('/api/v3/user/newuser', {
    method: 'DELETE',
    headers: otherHeaders,
  });
  assert.equal(deleteAgain.status, 404);

  // And the account can never log in again.
  const loginAfter = await login('newuser', 'newpass123');
  assert.equal(loginAfter.status, 400);
});