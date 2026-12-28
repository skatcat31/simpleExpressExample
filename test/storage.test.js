import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-storage-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');

const storeModule = await import('../plugins/store.js');
const authModule = await import('../plugins/auth.js');

const store = storeModule.default;
const { FileStore } = storeModule;
const auth = authModule.default;
const { createAuth } = authModule;

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

test('first run seeds demo collections and creates folders', async () => {
  assert.equal(store.seeded, true);
  assert.equal(store.dataDir, process.env.DATA_DIR);
  assert.deepEqual(
    (await store.list('pets')).map((pet) => pet.id),
    [1, 2, 3],
  );
  assert.deepEqual(
    (await store.list('orders')).map((order) => order.id),
    [1],
  );
  assert.deepEqual(
    (await store.list('users')).map((user) => user.username),
    ['user1', 'theUser'],
  );
  assert.deepEqual(await store.list('sessions'), []);

  const folders = await import('node:fs/promises').then((fs) => fs.readdir(store.dataDir));
  assert.deepEqual(folders.sort(), ['orders', 'pets', 'sessions', 'uploads', 'users']);
});

test('records are stored as one JSON file per record', async () => {
  await store.put('pets', '99', { id: 99, name: 'Rex' });
  const recordPath = path.join(store.dataDir, 'pets', '99.json');
  const raw = await readFile(recordPath, 'utf8');
  assert.deepEqual(JSON.parse(raw), { id: 99, name: 'Rex' });
  assert.ok(raw.endsWith('\n'));

  assert.equal((await store.get('pets', '99')).name, 'Rex');
  assert.equal(await store.has('pets', '99'), true);
  assert.equal(await store.nextId('pets'), 100);

  assert.equal(await store.delete('pets', '99'), true);
  assert.equal(await store.get('pets', '99'), undefined);
  assert.equal(await store.delete('pets', '99'), false);
  assert.equal(await store.nextId('pets'), 4);
});

test('user keys with URL-sensitive characters stay inside the folder', async () => {
  await store.put('users', 'a b', { id: 500, username: 'a b' });
  const folder = path.join(store.dataDir, 'users');
  const names = (await import('node:fs/promises').then((fs) => fs.readdir(folder))).filter(
    (name) => name.startsWith('a'),
  );
  assert.equal(names.length, 1);
  assert.equal((await store.get('users', 'a b')).id, 500);
  assert.equal(await store.delete('users', 'a b'), true);

  assert.throws(() => store.recordPath('users', '../escape'), TypeError);
  assert.throws(() => store.recordPath('users', ''), TypeError);
  assert.throws(() => store.recordPath('unknown', '1'), TypeError);
});

test('existing data folders are not reseeded on restart', async () => {
  const freshDir = path.join(tmpRoot, 'fresh-data');
  const first = new FileStore(freshDir);
  await first.init();
  assert.equal(first.seeded, true);
  for (const pet of await first.list('pets')) {
    await first.delete('pets', String(pet.id));
  }

  const restarted = new FileStore(freshDir);
  await restarted.init();
  assert.equal(restarted.seeded, false);
  assert.deepEqual(await restarted.list('pets'), []);

  const emptyDir = path.join(tmpRoot, 'empty-data');
  await mkdir(emptyDir, { recursive: true });
  const empty = new FileStore(emptyDir);
  await empty.init();
  assert.equal(empty.seeded, false);
  assert.deepEqual(await empty.list('users'), []);
});

test('uploads are saved under data/uploads/<petId>/', async () => {
  const result = await store.saveUpload(42, Buffer.from('image-bytes'));
  assert.match(result.fileName, /^[0-9a-f-]+$/);
  const savedPath = path.join(store.dataDir, 'uploads', '42', result.fileName);
  const info = await stat(savedPath);
  assert.ok(info.isFile());
  assert.equal(await readFile(savedPath, 'utf8'), 'image-bytes');
  assert.equal(result.relativePath, `uploads/42/${result.fileName}`);
});

test('auth verifies users and manages session tokens', async () => {
  assert.equal((await auth.verify('user1', 'password')).username, 'user1');
  assert.equal((await auth.verify('theUser', '12345')).username, 'theUser');
  assert.equal(await auth.verify('user1', 'wrong'), undefined);
  assert.equal(await auth.verify('missing', 'password'), undefined);
  assert.equal(await auth.verify('user1', undefined), undefined);

  const session = await auth.createSession('user1');
  assert.match(session.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(session.scopes, ['read:pets', 'write:pets']);
  assert.ok((await auth.getSession(session.token)).expiresAt);
  const sessionFile = path.join(store.dataDir, 'sessions', `${session.token}.json`);
  assert.equal(JSON.parse(await readFile(sessionFile, 'utf8')).username, 'user1');

  assert.equal(await auth.revoke(session.token), true);
  assert.equal(await auth.getSession(session.token), undefined);
  assert.equal(await auth.revoke(session.token), false);
  assert.equal(await auth.getSession('not-a-token'), undefined);
});

test('expired sessions are rejected and removed', async () => {
  const expiringAuth = createAuth(store, { ttlMs: -1000 });
  const session = await expiringAuth.createSession('user1');
  assert.equal(await auth.getSession(session.token), undefined);
  await assert.rejects(stat(path.join(store.dataDir, 'sessions', `${session.token}.json`)), {
    code: 'ENOENT',
  });
});

test('simpleexpress createApp loads the plugins into app.locals', async () => {
  const { app } = await import('../app.js');
  assert.equal(app.locals.plugins.store, store);
  assert.equal(app.locals.plugins.auth, auth);
  assert.equal(typeof app, 'function');
});
