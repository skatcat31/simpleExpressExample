import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_SCRYPT_PARAMS,
  hashPassword,
  looksHashed,
  resolveScryptParams,
  verifyPassword,
} from '../plugins/passwords.js';

const ENV_KEYS = ['SCRYPT_N', 'SCRYPT_R', 'SCRYPT_P'];

function withCleanEnv(fn) {
  const saved = ENV_KEYS.map((key) => process.env[key]);
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  try {
    return fn();
  } finally {
    ENV_KEYS.forEach((key, index) => {
      if (saved[index] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[index];
      }
    });
  }
}

test('hashPassword produces self-describing salted records', async () => {
  await withCleanEnv(() => {
    const first = hashPassword('correct horse battery staple');
    return first.then(async (hash) => {
      const second = await hashPassword('correct horse battery staple');
      assert.match(hash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
      assert.notEqual(hash, second, 'each hash uses a fresh random salt');
      assert.equal(looksHashed(hash), true);
      assert.equal(looksHashed('plaintext'), false);
      assert.equal(looksHashed(42), false);
      assert.equal(await verifyPassword(hash, 'correct horse battery staple'), true);
      assert.equal(await verifyPassword(hash, 'wrong password'), false);

      // Flipping one character of the stored digest must fail verification.
      const [, n, r, p, salt, key] = hash.split('$');
      const flipped = `${key[0] === 'a' ? 'b' : 'a'}${key.slice(1)}`;
      assert.equal(await verifyPassword(`scrypt$${n}$${r}$${p}$${salt}$${flipped}`, 'correct horse battery staple'), false);
    });
  });
});

test('verifyPassword fails closed on malformed records and input', async () => {
  assert.equal(await verifyPassword('plaintext-password', 'password'), false);
  assert.equal(await verifyPassword('', 'password'), false);
  assert.equal(await verifyPassword(null, 'password'), false);
  assert.equal(await verifyPassword(undefined, 'password'), false);
  assert.equal(await verifyPassword('scrypt$', 'password'), false);
  assert.equal(await verifyPassword('scrypt$16384$8$1$abcd', 'password'), false, 'too few parts');
  assert.equal(await verifyPassword('scrypt$a$b$c$abcd$ef01', 'password'), false, 'non-numeric params');
  assert.equal(await verifyPassword('scrypt$0$8$1$abcd$ef01', 'password'), false, 'N below minimum');
  assert.equal(await verifyPassword('scrypt$16384$0$1$abcd$ef01', 'password'), false, 'r below minimum');
  assert.equal(await verifyPassword('scrypt$16384$8$0$abcd$ef01', 'password'), false, 'p below minimum');
  assert.equal(await verifyPassword('scrypt$16384$8$1$zz$ef01', 'password'), false, 'invalid salt hex');
  assert.equal(await verifyPassword('scrypt$16384$8$1$abcd$nope', 'password'), false, 'invalid key hex');
  assert.equal(await verifyPassword('scrypt$16384$8$1$$ef01', 'password'), false, 'empty salt');
  assert.equal(await verifyPassword('scrypt$16384$8$1$abcd$', 'password'), false, 'empty key');

  const hash = await hashPassword('password123');
  assert.equal(await verifyPassword(hash, ''), false, 'empty password');
  assert.equal(await verifyPassword(hash, 12345), false, 'non-string password');
  assert.equal(await verifyPassword(hash, undefined), false);
});

test('resolveScryptParams honors env overrides with a safe floor', () => {
  withCleanEnv(() => {
    assert.deepEqual(resolveScryptParams(), DEFAULT_SCRYPT_PARAMS);

    process.env.SCRYPT_N = '4096';
    assert.deepEqual(resolveScryptParams(), { N: 4096, r: 8, p: 1 });

    process.env.SCRYPT_N = '3'; // below the floor
    assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);

    process.env.SCRYPT_N = '5000'; // not a power of two
    assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);

    process.env.SCRYPT_N = String(2 ** 21); // above the ceiling
    assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);

    process.env.SCRYPT_N = 'garbage';
    assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);

    process.env.SCRYPT_R = '0';
    assert.equal(resolveScryptParams().r, 1);

    process.env.SCRYPT_P = '-2';
    assert.equal(resolveScryptParams().p, 1);
  });
});

test('hashes stay verifiable when the work factor changes', async () => {
  await withCleanEnv(async () => {
    process.env.SCRYPT_N = '4096';
    const hash = await hashPassword('rotate-me');
    assert.match(hash, /^scrypt\$4096\$8\$1\$/);

    // The stored params travel with the hash, so verification keeps working
    // after operators raise the default work factor.
    delete process.env.SCRYPT_N;
    assert.equal(resolveScryptParams().N, DEFAULT_SCRYPT_PARAMS.N);
    assert.equal(await verifyPassword(hash, 'rotate-me'), true);
    assert.equal(await verifyPassword(hash, 'wrong'), false);
  });
});

test('hashPassword rejects empty or non-string passwords', async () => {
  await assert.rejects(() => hashPassword(''), TypeError);
  await assert.rejects(() => hashPassword(undefined), TypeError);
  await assert.rejects(() => hashPassword(12345), TypeError);
});