import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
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

test('create user stores JSON and returns it', async () => {
  const response = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'newuser',
      firstName: 'New',
      lastName: 'User',
      email: 'new@example.com',
      password: 'secret',
      phone: '555-0101',
      userStatus: 1,
    }),
  });
  assert.equal(response.status, 200);
  const user = await response.json();
  assert.equal(user.id, 3);
  assert.equal(user.username, 'newuser');
  assert.deepEqual(
    JSON.parse(await readFile(path.join(dataDir, 'users', 'newuser.json'), 'utf8')),
    user,
  );

  const duplicate = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newuser' }),
  });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).message, /already exists/);

  const invalid = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'No Username' }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).message, 'Invalid username supplied');
});

test('create user accepts XML and urlencoded bodies', async () => {
  const xml = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml', Accept: 'application/xml' },
    body: `<user>
      <id>10</id>
      <username>xmluser</username>
      <firstName>XML</firstName>
      <password>12345</password>
      <userStatus>2</userStatus>
    </user>`,
  });
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type'), /^application\/xml/);
  const xmlBody = await xml.text();
  assert.match(xmlBody, /^<user><id>10<\/id><username>xmluser<\/username>/);
  assert.match(xmlBody, /<password>12345<\/password><userStatus>2<\/userStatus>/);

  const stored = JSON.parse(await readFile(path.join(dataDir, 'users', 'xmluser.json'), 'utf8'));
  assert.equal(stored.id, 10);
  assert.equal(stored.password, '12345');
  assert.equal(stored.userStatus, 2);

  const form = await request('/api/v3/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'formuser', id: '11', userStatus: '3' }),
  });
  assert.equal(form.status, 200);
  const formUser = await form.json();
  assert.equal(formUser.id, 11);
  assert.equal(formUser.userStatus, 3);
  assert.equal(formUser.username, 'formuser');
});

test('createWithList creates all users and returns the first', async () => {
  const response = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([
      { username: 'list1', firstName: 'One' },
      { username: 'list2', firstName: 'Two', id: 20 },
    ]),
  });
  assert.equal(response.status, 200);
  const first = await response.json();
  assert.equal(first.username, 'list1');
  assert.equal(first.id, 12);

  assert.equal((await stat(path.join(dataDir, 'users', 'list1.json'))).isFile(), true);
  const second = JSON.parse(await readFile(path.join(dataDir, 'users', 'list2.json'), 'utf8'));
  assert.equal(second.id, 20);

  const duplicate = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ username: 'list3' }, { username: 'list1' }]),
  });
  assert.equal(duplicate.status, 400);

  const repeated = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ username: 'same' }, { username: 'same' }]),
  });
  assert.equal(repeated.status, 400);

  const empty = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([]),
  });
  assert.equal(empty.status, 400);

  const missingName = await request('/api/v3/user/createWithList', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ firstName: 'No Name' }]),
  });
  assert.equal(missingName.status, 400);
});

test('get user returns JSON, XML, and 404', async () => {
  const json = await request('/api/v3/user/user1');
  assert.equal(json.status, 200);
  const user = await json.json();
  assert.equal(user.username, 'user1');
  assert.equal(user.password, 'password');

  const xml = await request('/api/v3/user/theUser', {
    headers: { Accept: 'application/xml' },
  });
  assert.equal(xml.status, 200);
  assert.match(xml.headers.get('content-type'), /^application\/xml/);
  assert.match(await xml.text(), /^<user><id>2<\/id><username>theUser<\/username>/);

  const missing = await request('/api/v3/user/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).message, 'User not found');
});

test('update user merges fields and returns 200 with no body', async () => {
  const response = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'Updated', email: 'updated@example.com', password: 'newpass' }),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');

  const fetched = await request('/api/v3/user/newuser');
  assert.equal(fetched.status, 200);
  const user = await fetched.json();
  assert.equal(user.username, 'newuser');
  assert.equal(user.firstName, 'Updated');
  assert.equal(user.lastName, 'User');
  assert.equal(user.password, 'newpass');

  const xmlUpdate = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/xml' },
    body: '<user><firstName>XML Updated</firstName></user>',
  });
  assert.equal(xmlUpdate.status, 200);
  assert.equal((await request('/api/v3/user/newuser').then((r) => r.json())).firstName, 'XML Updated');

  const missing = await request('/api/v3/user/nobody', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'No One' }),
  });
  assert.equal(missing.status, 404);

  const invalid = await request('/api/v3/user/newuser', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userStatus: 'not-a-number' }),
  });
  assert.equal(invalid.status, 400);
});

test('created and updated users can log in', async () => {
  const oldPassword = await request('/api/v3/user/login?username=newuser&password=secret');
  assert.equal(oldPassword.status, 400);
  const newPassword = await request('/api/v3/user/login?username=newuser&password=newpass');
  assert.equal(newPassword.status, 200);
  assert.match(await newPassword.json(), /^[0-9a-f]{64}$/);
});

test('delete user removes the record', async () => {
  const deleted = await request('/api/v3/user/newuser', { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal(await deleted.text(), '');

  const gone = await request('/api/v3/user/newuser');
  assert.equal(gone.status, 404);

  const again = await request('/api/v3/user/newuser', { method: 'DELETE' });
  assert.equal(again.status, 404);
});
