// Unit tests for the encryption-at-rest layer: plugins/crypto.js,
// plugins/passwords.js, plugins/store.js.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-crypto-'));
const ENC_KEY = randomBytes(32).toString('base64');
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.PA_ENC_KEY = ENC_KEY;
process.env.SCRYPT_N = '4096';

const {
  EncryptionKeyError,
  requireKey,
  resetKeyCache,
  encryptString,
  decryptString,
} = await import('../plugins/crypto.js');
const {
  hashPassword,
  verifyPassword,
  looksHashed,
  resolveScryptParams,
  DEFAULT_SCRYPT_PARAMS,
} = await import('../plugins/passwords.js');
const storeModule = await import('../plugins/store.js');
const { FileStore, resolveDataDir, COLLECTION_NAMES } = storeModule;
const store = storeModule.default;

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

test('requireKey fails closed without PA_ENC_KEY', () => {
  const saved = process.env.PA_ENC_KEY;
  delete process.env.PA_ENC_KEY;
  resetKeyCache();
  assert.throws(() => requireKey(), EncryptionKeyError);
  assert.throws(() => requireKey(), /PA_ENC_KEY is not set/);
  process.env.PA_ENC_KEY = saved;
  resetKeyCache();
  assert.equal(requireKey().length, 32);
});

test('requireKey rejects keys that are not 32 bytes', () => {
  const saved = process.env.PA_ENC_KEY;
  process.env.PA_ENC_KEY = randomBytes(16).toString('base64');
  resetKeyCache();
  assert.throws(() => requireKey(), /exactly 32 bytes/);
  process.env.PA_ENC_KEY = saved;
  resetKeyCache();
});

test('encryptString/decryptString round-trips with the v1 envelope', () => {
  const payload = encryptString('hello 世界');
  const parts = payload.split('.');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'v1');
  assert.equal(decryptString(payload), 'hello 世界');
});

test('decryptString rejects tampered ciphertext and wrong keys', () => {
  const payload = encryptString('secret');
  const parts = payload.split('.');
  // Flip a bit in the ciphertext segment.
  const ct = Buffer.from(parts[3], 'base64');
  ct[0] ^= 0xff;
  parts[3] = ct.toString('base64');
  assert.throws(() => decryptString(parts.join('.')), /tampered|Decryption failed/);

  // Same payload, different key => auth tag fails.
  const saved = process.env.PA_ENC_KEY;
  process.env.PA_ENC_KEY = randomBytes(32).toString('base64');
  resetKeyCache();
  assert.throws(() => decryptString(payload), /Decryption failed/);
  process.env.PA_ENC_KEY = saved;
  resetKeyCache();
  assert.equal(decryptString(payload), 'secret');
});

test('decryptString rejects malformed payloads', () => {
  assert.throws(() => decryptString('not-a-valid-envelope'), /Malformed/);
  assert.throws(() => decryptString('v2.aaa.bbb.ccc'), /Malformed/);
  assert.throws(() => decryptString('v1.' + Buffer.alloc(12).toString('base64') + '.' + Buffer.alloc(16).toString('base64') + '.'), /Malformed/);
  assert.throws(() => decryptString(42), /requires a string/);
});

test('encryptString requires a string', () => {
  assert.throws(() => encryptString({}), TypeError);
});

test('passwords: scrypt hash/verify round-trip', async () => {
  const hash = await hashPassword('correct horse battery staple');
  assert.ok(looksHashed(hash));
  assert.ok(await verifyPassword(hash, 'correct horse battery staple'));
  assert.ok(!(await verifyPassword(hash, 'wrong password')));
});

test('passwords: defensive verification paths', async () => {
  assert.ok(!(await verifyPassword('plaintext', 'x')));
  assert.ok(!(await verifyPassword('scrypt$too$few', 'x')));
  assert.ok(!(await verifyPassword(null, 'x')));
  assert.ok(!(await verifyPassword('scrypt$1$8$1$aabb$ccdd', 'x'))); // N < 2
  assert.ok(!(await verifyPassword('scrypt$x$8$1$aabb$ccdd', 'x'))); // NaN params
  assert.ok(!(await verifyPassword('scrypt$4096$8$1$zz$ccdd', 'x'))); // malformed hex
  assert.ok(!(await verifyPassword('scrypt$4096$8$1$aabb$', 'x'))); // empty key part
  await assert.rejects(() => hashPassword(''), TypeError);
  await assert.rejects(() => hashPassword(42), TypeError);
});

test('passwords: resolveScryptParams honors env with sane bounds', () => {
  process.env.SCRYPT_N = '4096';
  process.env.SCRYPT_R = '2';
  process.env.SCRYPT_P = '1';
  assert.deepEqual(resolveScryptParams(), { N: 4096, r: 2, p: 1 });

  process.env.SCRYPT_N = 'not-a-number';
  assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);
  process.env.SCRYPT_N = '100'; // below MIN_N
  assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);
  process.env.SCRYPT_N = String(2 ** 21 + 2); // above MAX_N and not a power of two
  assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);
  process.env.SCRYPT_R = '0'; // clamped to 1
  assert.equal(resolveScryptParams().r, 1);
  delete process.env.SCRYPT_N;
  delete process.env.SCRYPT_R;
  delete process.env.SCRYPT_P;
});

test('store: seeds every collection on a fresh data dir', async () => {
  const accounts = await store.list('accounts');
  assert.ok(accounts.length >= 7);
  assert.ok(accounts.every((account) => looksHashed(account.passwordHash)));
  const members = await store.list('members');
  assert.deepEqual(
    members.map((member) => member.id).sort(),
    ['member-alice', 'member-lena', 'member-omar'],
  );
  for (const collection of COLLECTION_NAMES) {
    assert.ok(Array.isArray(await store.list(collection)), collection);
  }
});

test('store: records are encrypted at rest', async () => {
  const file = store.recordPath('accounts', 'acct-foster');
  const raw = await readFile(file, 'utf8');
  assert.ok(raw.startsWith('v1.'));
  assert.ok(!raw.includes('scrypt$'));
  assert.ok(!raw.includes('demo-password'));
  assert.ok(!raw.includes('dr.foster'));
  assert.throws(() => JSON.parse(raw));
});

test('store: get/put/has/delete round-trip', async () => {
  const original = await store.get('providers', 'prov-foster');
  assert.equal(original.id, 'prov-foster');
  assert.ok(await store.has('providers', 'prov-foster'));
  assert.equal(await store.get('providers', 'prov-nobody'), undefined);
  assert.equal(await store.has('providers', 'prov-nobody'), false);

  await store.put('providers', 'prov-test', { id: 'prov-test', npi: '9999999999' });
  assert.deepEqual(await store.get('providers', 'prov-test'), { id: 'prov-test', npi: '9999999999' });
  assert.equal(await store.delete('providers', 'prov-test'), true);
  assert.equal(await store.delete('providers', 'prov-test'), false);
  assert.equal(await store.get('providers', 'prov-test'), undefined);
});

test('store: rejects unknown collections and unsafe keys', async () => {
  await assert.rejects(() => store.list('notACollection'), TypeError);
  await assert.rejects(() => store.get('notACollection', 'x'), TypeError);
  await assert.rejects(() => store.put('providers', '../escape', {}), TypeError);
  await assert.rejects(() => store.put('providers', 'a/b', {}), TypeError);
  await assert.rejects(() => store.put('providers', '', {}), TypeError);
});

test('store: list is sorted by key', async () => {
  const ids = (await store.list('organizations')).map((org) => org.id);
  assert.deepEqual(ids, [...ids].sort());
});

test('resolveDataDir: explicit > env > default', () => {
  assert.equal(resolveDataDir('/tmp/somewhere'), path.resolve('/tmp/somewhere'));
  assert.equal(resolveDataDir(), path.resolve(process.env.DATA_DIR));
  const saved = process.env.DATA_DIR;
  delete process.env.DATA_DIR;
  assert.equal(resolveDataDir(), path.resolve(import.meta.dirname, '..', 'data'));
  process.env.DATA_DIR = saved;
});

test('FileStore: a second instance seeds its own directory', async () => {
  const otherDir = path.join(tmpRoot, 'other-data');
  const second = new FileStore(otherDir);
  await second.init();
  assert.equal(second.seeded, true);
  // Idempotent: a second init does not re-seed.
  await second.init();
  assert.equal(second.initialized, true);
  const accounts = await second.list('accounts');
  assert.ok(accounts.length >= 7);
  assert.ok((await second.get('accounts', 'acct-foster')).username === 'dr.foster');
  await rm(otherDir, { recursive: true, force: true });
});