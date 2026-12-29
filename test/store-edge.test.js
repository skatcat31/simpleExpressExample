import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-store-edge-'));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = path.join(tmpRoot, 'data');

const { FileStore, resolveDataDir } = await import('../plugins/store.js');
const { createAuth } = await import('../plugins/auth.js');

after(async () => {
  if (originalDataDir === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = originalDataDir;
  }
  await rm(tmpRoot, { recursive: true, force: true });
});

test('resolveDataDir resolves explicit, environment, and default paths', () => {
  assert.equal(resolveDataDir(path.join(tmpRoot, 'explicit')), path.resolve(path.join(tmpRoot, 'explicit')));
  assert.equal(resolveDataDir(), path.resolve(process.env.DATA_DIR));

  const saved = process.env.DATA_DIR;
  delete process.env.DATA_DIR;
  try {
    assert.equal(resolveDataDir(), path.resolve(process.cwd(), 'data'));
  } finally {
    process.env.DATA_DIR = saved;
  }
});

test('initialized stores can be initialized again', async () => {
  const store = new FileStore(path.join(tmpRoot, 'initialized'));
  await store.init();
  assert.equal(await store.init(), store);
  assert.equal(store.initialized, true);
});

test('directory checks propagate non-ENOENT filesystem errors', async () => {
  const blocker = path.join(tmpRoot, 'not-a-directory');
  await writeFile(blocker, 'file', 'utf8');

  const store = new FileStore(path.join(blocker, 'data'));
  await assert.rejects(store.init(), { code: 'ENOTDIR' });
});

test('record listing falls back to keys when IDs are missing', async () => {
  const store = new FileStore(path.join(tmpRoot, 'missing-ids'));
  await store.init();
  await store.put('pets', 'z-no-id', { name: 'No ID', photoUrls: [] });

  const pets = await store.list('pets');
  assert.equal(pets.length, 4);
  assert.ok(pets.some((pet) => pet.name === 'No ID'));
  assert.equal(await store.nextId('pets'), 4);
});

test('failed atomic writes and deletes propagate and clean temporary files', async () => {
  const store = new FileStore(path.join(tmpRoot, 'write-failure'));
  await store.init();
  const target = path.join(store.dataDir, 'pets', '42.json');
  await mkdir(target, { recursive: true });

  await assert.rejects(store.put('pets', '42', { id: 42 }));
  await assert.rejects(store.get('pets', '42'));
  await assert.rejects(store.delete('pets', '42'));

  const leftovers = (await readdir(path.join(store.dataDir, 'pets'))).filter((name) =>
    name.endsWith('.tmp'),
  );
  assert.deepEqual(leftovers, []);
});

test('auth wraps malformed store operations but propagates unexpected failures', async () => {
  const typeErrorAuth = createAuth({
    get: async () => {
      throw new TypeError('bad key');
    },
    delete: async () => {
      throw new TypeError('bad key');
    },
  });
  assert.equal(await typeErrorAuth.verify('user', 'password'), undefined);
  assert.equal(await typeErrorAuth.getSession('token'), undefined);
  assert.equal(await typeErrorAuth.revoke('token'), false);
  assert.equal(await typeErrorAuth.revoke(''), false);
  assert.equal(await typeErrorAuth.getSession(''), undefined);

  const brokenAuth = createAuth(
    {
      get: async () => {
        throw new RangeError('broken');
      },
      put: async (_collection, _key, value) => value,
      delete: async () => {
        throw new RangeError('broken');
      },
    },
    { ttlMs: 1000, scopes: ['read:pets'] },
  );
  await assert.rejects(brokenAuth.verify('user', 'password'), { message: 'broken' });
  await assert.rejects(brokenAuth.getSession('token'), { message: 'broken' });
  await assert.rejects(brokenAuth.revoke('token'), { message: 'broken' });

  const session = await brokenAuth.createSession('user');
  assert.equal(session.scopes[0], 'read:pets');
});
