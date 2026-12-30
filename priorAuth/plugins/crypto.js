// AES-256-GCM encryption for records at rest. Fails CLOSED: the app refuses
// to work without PA_ENC_KEY (32 bytes, base64 — generate with
// `openssl rand -base64 32`). Records are stored as
// `v1.<iv>.<tag>.<ciphertext>` (all base64); the version prefix allows
// future algorithm rotation without ambiguity.
//
// HIPAA alignment: §164.312(a)(2)(iv) encryption at rest is an addressable
// specification; this example implements it as required (fail closed).

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_ENV = 'PA_ENC_KEY';
const VERSION = 'v1';
const IV_BYTES = 12; // standard for AES-GCM
const TAG_BYTES = 16; // GCM auth tag

export class EncryptionKeyError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'EncryptionKeyError';
  }
}

let cachedKey;
let cachedFrom;

// Reads PA_ENC_KEY lazily so tests can set/rotate the environment before
// first use. The cache is keyed on the raw env value, so changing the env
// value in-process picks up the new key (records encrypted under the old
// key then fail to decrypt — documented: rotate via data/ reset).
export function requireKey() {
  const raw = process.env[KEY_ENV];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new EncryptionKeyError(
      'PA_ENC_KEY is not set. Generate one with: openssl rand -base64 32',
    );
  }
  if (cachedKey && cachedFrom === raw) {
    return cachedKey;
  }
  let key;
  // Buffer.from is lenient with base64 (never throws); the length check
  // below is the real validation.
  key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) {
    throw new EncryptionKeyError('PA_ENC_KEY must decode to exactly 32 bytes (openssl rand -base64 32)');
  }
  cachedKey = key;
  cachedFrom = raw;
  return key;
}

// Test hook: drop the cached key so a changed PA_ENC_KEY is re-read.
export function resetKeyCache() {
  cachedKey = undefined;
  cachedFrom = undefined;
}

export function encryptString(plaintext) {
  if (typeof plaintext !== 'string') {
    throw new TypeError('encryptString requires a string');
  }
  const key = requireKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join('.');
}

export function decryptString(payload) {
  if (typeof payload !== 'string') {
    throw new Error('decryptString requires a string payload');
  }
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Malformed encrypted payload');
  }
  let key;
  try {
    key = requireKey();
  } catch (error) {
    throw new Error(`Cannot decrypt record: ${error.message}`);
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) {
    throw new Error('Malformed encrypted payload');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Decryption failed: wrong PA_ENC_KEY or tampered data');
  }
}

export default {
  EncryptionKeyError,
  requireKey,
  resetKeyCache,
  encryptString,
  decryptString,
};