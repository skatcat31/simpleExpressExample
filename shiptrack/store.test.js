// Unit tests for the file store plugin: key guards, data-dir resolution,
// and the read/write failure paths. App-level store behaviour is covered
// through the API in the domain tests.

import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { COLLECTION_NAMES, FileStore, resolveDataDir } from './plugins/store.js';

// chmod-based failure tests are meaningless as root (permissions bypassed).
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

async function tempStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shiptrack-store-'));
  const store = new FileStore(dir);
  await store.init();
  return { dir, store };
}

test('rejects unsafe record keys and unknown collections', async () => {
  const { dir, store } = await tempStore();
  try {
    assert.throws(() => store.recordPath('parcels', ''), TypeError);
    assert.throws(() => store.recordPath('parcels', 42), TypeError);
    assert.throws(() => store.recordPath('parcels', '.'), TypeError);
    assert.throws(() => store.recordPath('parcels', '..'), TypeError);
    assert.throws(() => store.recordPath('parcels', 'a/b'), TypeError);
    assert.throws(() => store.recordPath('parcels', 'a\\b'), TypeError);
    assert.throws(() => store.recordPath('parcels', 'a\0b'), TypeError);
    assert.throws(() => store.recordPath('bogus', 'key'), /Unknown collection/);
    assert.equal(store.collectionDir('parcels'), path.join(dir, 'parcels'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('init creates the collections and is idempotent', async () => {
  const { dir, store } = await tempStore();
  try {
    for (const collection of COLLECTION_NAMES) {
      const stats = await stat(path.join(dir, collection));
      assert.ok(stats.isDirectory());
    }
    assert.equal(await store.init(), store);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveDataDir honours explicit dir, DATA_DIR, then the default', () => {
  const original = process.env.DATA_DIR;
  try {
    assert.equal(resolveDataDir('/tmp/somewhere'), path.resolve('/tmp/somewhere'));
    process.env.DATA_DIR = '/tmp/env-dir';
    assert.equal(resolveDataDir(), path.resolve('/tmp/env-dir'));
    delete process.env.DATA_DIR;
    assert.equal(resolveDataDir(), path.resolve(import.meta.dirname, 'data'));
  } finally {
    if (original === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = original;
    }
  }
});

test('round-trips records', async () => {
  const { store } = await tempStore();
  try {
    await store.put('parcels', 'ST-TEST', { trackingNumber: 'ST-TEST', status: 'label_created' });
    const record = await store.get('parcels', 'ST-TEST');
    assert.equal(record.status, 'label_created');
    const records = await store.list('parcels');
    assert.equal(records.length, 1);
    assert.deepEqual(await store.list('events'), []);
  } finally {
    await rm(store.dataDir, { recursive: true, force: true });
  }
});

test('read failures propagate', async (t) => {
  if (isRoot) {
    t.skip('root bypasses file permissions');
    return;
  }
  const { dir, store } = await tempStore();
  try {
    await store.put('parcels', 'ST-TEST', { trackingNumber: 'ST-TEST' });
    const file = path.join(dir, 'parcels', 'ST-TEST.json');
    await chmod(file, 0);
    try {
      await assert.rejects(() => store.get('parcels', 'ST-TEST'));
    } finally {
      await chmod(file, 0o644);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('write failures propagate', async (t) => {
  if (isRoot) {
    t.skip('root bypasses file permissions');
    return;
  }
  const { dir, store } = await tempStore();
  try {
    const collectionDir = path.join(dir, 'parcels');
    await chmod(collectionDir, 0o500); // read+execute, no write
    try {
      await assert.rejects(() => store.put('parcels', 'ST-NEW', { trackingNumber: 'ST-NEW' }));
    } finally {
      await chmod(collectionDir, 0o755);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});