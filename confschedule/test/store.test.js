// Unit tests for the file-backed store plugin: seeding, CRUD, id
// allocation, and the key/collection guards. DATA_DIR must be set before
// importing the store (the singleton seeds at import time), hence the
// dynamic import.

import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'confschedule-store-test-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
const { default: store, FileStore, COLLECTION_NAMES, buildSeedRecords, resolveDataDir } =
  await import('../plugins/store.js');

test('fresh data dir is seeded once', async () => {
  assert.equal(store.seeded, true);
  assert.equal(store.initialized, true);
  const conferences = await store.list('conferences');
  const speakers = await store.list('speakers');
  const sessions = await store.list('sessions');
  assert.equal(conferences.length, 2);
  assert.equal(speakers.length, 4);
  assert.equal(sessions.length, 7);
  // Six published (grid renders immediately), one submitted (workflow demo).
  assert.equal(sessions.filter((s) => s.status === 'published').length, 6);
  assert.equal(sessions.filter((s) => s.status === 'submitted').length, 1);
});

test('existing data dir is not re-seeded and keeps mutations', async () => {
  await store.delete('conferences', '2');
  const reopened = new FileStore(store.dataDir);
  await reopened.init();
  assert.equal(reopened.seeded, false);
  const conferences = await reopened.list('conferences');
  assert.equal(conferences.length, 1);
  assert.equal(conferences[0].id, '1');
});

test('put/get round-trips records and get misses return undefined', async () => {
  const record = { id: 'x1', name: 'Round Trip', nested: { a: [1, 2, 3] } };
  await store.put('speakers', 'x1', record);
  assert.deepEqual(await store.get('speakers', 'x1'), record);
  assert.equal(await store.has('speakers', 'x1'), true);
  assert.equal(await store.get('speakers', 'missing-record'), undefined);
  assert.equal(await store.has('speakers', 'missing-record'), false);
  await store.delete('speakers', 'x1');
});

test('list is ordered by numeric id, not readdir order', async () => {
  await store.put('conferences', '10', { id: '10', name: 'Later' });
  const ids = (await store.list('conferences')).map((c) => c.id);
  assert.deepEqual(ids, ['1', '10']);
  await store.delete('conferences', '10');
});

test('nextId allocates max+1', async () => {
  assert.equal(await store.nextId('sessions'), 8);
  await store.put('sessions', '10', { id: '10' });
  assert.equal(await store.nextId('sessions'), 11);
  await store.delete('sessions', '10');
});

test('delete reports whether a record existed', async () => {
  assert.equal(await store.delete('conferences', 'no-such-conference'), false);
});

test('unknown collections and traversal-shaped keys are rejected', async () => {
  assert.throws(() => store.collectionDir('nonesuch'), TypeError);
  await assert.rejects(() => store.get('nonesuch', 'k'), TypeError);
  for (const key of ['', '.', '..', 'a/b', 'a\\b', 'bad\0key', 42, null]) {
    assert.throws(() => store.recordPath('sessions', key), TypeError);
  }
});

test('put and delete surface filesystem failures', { skip: process.getuid?.() === 0 }, async () => {
  // A read-only collection directory makes writeFile/unlink fail with
  // EACCES: put must clean up its temp file and rethrow, delete must
  // rethrow non-ENOENT errors. (Skipped as root: root bypasses chmod.)
  const locked = new FileStore(path.join(tmpRoot, 'locked-data'));
  await locked.init();
  const sessionsDir = path.join(locked.dataDir, 'sessions');
  await chmod(sessionsDir, 0o500);
  const permissionError = (error) => error.code === 'EACCES' || error.code === 'EPERM';
  try {
    await assert.rejects(() => locked.put('sessions', 'z1', { id: 'z1' }), permissionError);
    await assert.rejects(() => locked.delete('sessions', '1'), permissionError);
  } finally {
    await chmod(sessionsDir, 0o700);
  }
});

test('resolveDataDir prefers explicit dir, then DATA_DIR, then the default', () => {
  assert.equal(resolveDataDir('/tmp/explicit'), path.resolve('/tmp/explicit'));
  assert.equal(resolveDataDir(), path.resolve(process.env.DATA_DIR));
  const saved = process.env.DATA_DIR;
  delete process.env.DATA_DIR;
  const pluginsDir = path.join(import.meta.dirname, '..', 'plugins');
  assert.equal(resolveDataDir(), path.resolve(pluginsDir, '..', 'data'));
  process.env.DATA_DIR = saved;
});

test('buildSeedRecords anchors conferences in the future of the given day', () => {
  const { conferences, sessions } = buildSeedRecords('2027-01-01');
  assert.equal(conferences.length, 2);
  for (const conference of conferences) {
    assert.ok(conference.endDate >= '2027-01-01', 'conference must be upcoming');
    assert.ok(conference.startDate <= conference.endDate);
  }
  // DevSummit starts 60 days out and spans two days; DataDays 90 days out.
  assert.equal(conferences[0].startDate, '2027-03-02');
  assert.deepEqual(conferences[0].days, ['2027-03-02', '2027-03-03']);
  assert.equal(conferences[1].startDate, '2027-04-01');
  // Every session day is one of its conference's days.
  const daysById = new Map(conferences.map((c) => [c.id, c.days]));
  for (const session of sessions) {
    assert.ok(daysById.get(session.conferenceId).includes(session.day));
  }
});

test('COLLECTION_NAMES covers the persisted entities', () => {
  assert.deepEqual(COLLECTION_NAMES, ['conferences', 'sessions', 'speakers']);
});

// Remove the temp root once the file is done.
after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});