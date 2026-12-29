import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

export const SCRYPT_PREFIX = 'scrypt';

// OWASP Password Storage Cheat Sheet aligned baseline for scrypt. The stored
// hash is self-describing (params travel with it) so operators can raise the
// work factor later via SCRYPT_N/SCRYPT_R/SCRYPT_P without invalidating
// existing hashes.
export const DEFAULT_SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

const MIN_N = 4096;
const MAX_N = 2 ** 20;
const SALT_BYTES = 16;
const KEY_LENGTH = 64;

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : fallback;
}

export function resolveScryptParams() {
  let n = envInt('SCRYPT_N', DEFAULT_SCRYPT_PARAMS.N);
  if (n < MIN_N || n > MAX_N || (n & (n - 1)) !== 0) {
    n = DEFAULT_SCRYPT_PARAMS.N;
  }
  const r = Math.max(1, envInt('SCRYPT_R', DEFAULT_SCRYPT_PARAMS.r));
  const p = Math.max(1, envInt('SCRYPT_P', DEFAULT_SCRYPT_PARAMS.p));
  return { N: n, r, p };
}

// scrypt needs at least 128 * N * r bytes; allow headroom for tampered or
// future records without letting absurd values allocate unbounded memory.
function maxmemFor({ N, r }) {
  return 128 * N * r * 2;
}

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new TypeError('Password must be a non-empty string');
  }
  const { N, r, p } = resolveScryptParams();
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, KEY_LENGTH, {
    N,
    r,
    p,
    maxmem: maxmemFor({ N, r }),
  });
  return [SCRYPT_PREFIX, N, r, p, salt.toString('hex'), derived.toString('hex')].join('$');
}

export function looksHashed(stored) {
  return typeof stored === 'string' && stored.startsWith(`${SCRYPT_PREFIX}$`);
}

export async function verifyPassword(stored, password) {
  if (!looksHashed(stored) || typeof password !== 'string' || password.length === 0) {
    return false;
  }
  const parts = stored.split('$');
  if (parts.length !== 6) {
    return false;
  }
  const [, nText, rText, pText, saltText, keyText] = parts;
  const N = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  if (
    !Number.isSafeInteger(N) ||
    N < 2 ||
    !Number.isSafeInteger(r) ||
    r < 1 ||
    !Number.isSafeInteger(p) ||
    p < 1
  ) {
    return false;
  }
  const salt = Buffer.from(saltText, 'hex');
  const expected = Buffer.from(keyText, 'hex');
  if (salt.length === 0 || expected.length === 0) {
    return false;
  }
  // Buffer.from is lenient with hex; round-trip to reject malformed input.
  if (salt.toString('hex') !== saltText || expected.toString('hex') !== keyText) {
    return false;
  }
  let derived;
  try {
    derived = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: maxmemFor({ N, r }),
    });
  } catch {
    return false;
  }
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export default {
  hashPassword,
  verifyPassword,
  looksHashed,
  resolveScryptParams,
};