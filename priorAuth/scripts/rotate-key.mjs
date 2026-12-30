#!/usr/bin/env node
// scripts/rotate-key.mjs — re-encrypt every record under a new PA_ENC_KEY.
//
// Usage:
//   PA_ENC_KEY=<old> PA_NEW_KEY=<new> DATA_DIR=... npm run rotate-key [-- --dry-run]
//
// STOP THE SERVER FIRST. Two processes writing records concurrently across
// a key rotation can corrupt data; the rotation is a single-owner operation.
//
// What it does:
//   1. validates the new key, then verifies the OLD key decrypts EVERY record
//      (store collections, the IdP signing key, audit lines, tail anchor) —
//      aborts before any write if anything fails;
//   2. re-encrypts everything with the new key (atomic temp+rename writes),
//      rewriting the audit file and the tail anchor (fresh ts + HMAC);
//   3. runs a full verification pass under the new key (re-read from disk,
//      decrypt, audit chain + anchor).
//
// --dry-run performs step 1 only and writes nothing.
//
// Honest limitation (same as the anchor itself): this script trusts the
// caller's environment — rotating on a tampered data directory with a
// forged anchor just re-encrypts the forgery.

import { randomUUID } from 'node:crypto';
import { access, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const oldKeyRaw = process.env.PA_ENC_KEY;
const newKeyRaw = process.env.PA_NEW_KEY;
const dataDir = process.env.DATA_DIR;

function fail(message) {
  console.error(`rotate-key: ${message}`);
  process.exit(1);
}

if (typeof oldKeyRaw !== 'string' || oldKeyRaw.trim() === '') {
  fail('PA_ENC_KEY (the current key) must be set');
}
if (typeof newKeyRaw !== 'string' || newKeyRaw.trim() === '') {
  fail('PA_NEW_KEY must be set');
}
if (newKeyRaw.trim() === oldKeyRaw.trim()) {
  fail('PA_NEW_KEY must differ from PA_ENC_KEY');
}
if (typeof dataDir !== 'string' || dataDir.trim() === '') {
  fail('DATA_DIR must be set');
}
const resolvedDataDir = path.resolve(dataDir);
try {
  await access(resolvedDataDir);
} catch {
  fail(`DATA_DIR does not exist: ${resolvedDataDir}`);
}

const { requireKey, decryptString, encryptString } = await import('../plugins/crypto.js');

// Validate the new key before touching anything (the crypto cache is keyed
// on the raw env value, so switching back is safe).
process.env.PA_ENC_KEY = newKeyRaw;
try {
  requireKey();
} catch (error) {
  fail(`PA_NEW_KEY is not usable: ${error.message}`);
}
process.env.PA_ENC_KEY = oldKeyRaw;

// Importing store.js initializes the default store (idempotent mkdirs; it
// never seeds because the directory exists — checked above).
const { COLLECTION_NAMES } = await import('../plugins/store.js');

// --- collect every encrypted record ----------------------------------------

const recordFiles = []; // {file, plaintext} filled by the probe phase
for (const collection of COLLECTION_NAMES) {
  let names;
  try {
    names = await readdir(path.join(resolvedDataDir, collection));
  } catch (error) {
    if (error.code === 'ENOENT') {
      continue;
    }
    throw error;
  }
  for (const name of names) {
    if (name.endsWith('.json')) {
      recordFiles.push({ file: path.join(resolvedDataDir, collection, name) });
    }
  }
}
try {
  const keyFiles = await readdir(path.join(resolvedDataDir, 'keys'));
  for (const name of keyFiles) {
    if (name.endsWith('.key')) {
      recordFiles.push({ file: path.join(resolvedDataDir, 'keys', name) });
    }
  }
} catch (error) {
  if (error.code !== 'ENOENT') {
    throw error;
  }
}

const auditFile = path.join(resolvedDataDir, 'audit', 'audit.log.jsonl');
// The anchor path is computed locally (mirroring anchorPathFor() in
// plugins/audit.js) so the wrong-key case can be probed WITHOUT importing
// that module: its module-scope singleton loads the audit log, which would
// crash this script before it could report a clean abort.
const auditAnchorFile = path.join(path.dirname(auditFile), 'chain-head.json');
let auditLines = []; // {ciphertext, plaintext} filled by the probe phase
let anchorExists = false;
try {
  const raw = await readFile(auditFile, 'utf8');
  auditLines = raw
    .split('\n')
    .filter((line) => line !== '')
    .map((ciphertext) => ({ ciphertext }));
} catch (error) {
  if (error.code !== 'ENOENT') {
    throw error;
  }
}
try {
  await access(auditAnchorFile);
  anchorExists = true;
} catch {
  anchorExists = false;
}

// --- step 1: probe everything with the OLD key ------------------------------

const failures = [];
for (const record of recordFiles) {
  try {
    record.plaintext = decryptString((await readFile(record.file, 'utf8')).trim());
    JSON.parse(record.plaintext); // records are JSON; probe-parse too
  } catch (error) {
    failures.push(`${path.relative(resolvedDataDir, record.file)}: ${error.message}`);
  }
}
for (const [index, line] of auditLines.entries()) {
  try {
    line.plaintext = decryptString(line.ciphertext);
  } catch (error) {
    failures.push(`audit line ${index + 1}: ${error.message}`);
  }
}
if (anchorExists) {
  try {
    decryptString((await readFile(auditAnchorFile, 'utf8')).trim());
  } catch (error) {
    failures.push(`tail anchor: ${error.message}`);
  }
}

if (failures.length > 0) {
  console.error(`rotate-key: the current key does not decrypt everything; aborting.`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log(
  `rotate-key: old key verified against ${recordFiles.length} record(s)` +
    ` + ${auditLines.length} audit line(s)${anchorExists ? ' + tail anchor' : ''}`,
);

if (process.argv.includes('--dry-run')) {
  console.log('rotate-key: --dry-run — nothing written');
  process.exit(0);
}

// The audit module is imported only after the old key is proven to work
// (its singleton would crash the script on an unreadable log).
const { AuditLog, hashEntry, writeAuditAnchor } = await import('../plugins/audit.js');

// --- step 2: re-encrypt everything with the NEW key --------------------------

process.env.PA_ENC_KEY = newKeyRaw;

async function atomicWrite(file, contents) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, contents, 'utf8');
  try {
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

for (const record of recordFiles) {
  await atomicWrite(record.file, `${encryptString(record.plaintext)}\n`);
}

if (auditLines.length > 0) {
  const rotated = auditLines.map((line) => encryptString(line.plaintext));
  await atomicWrite(auditFile, `${rotated.join('\n')}\n`);
  // Fresh tail anchor under the new key: same chain head (hashes cover
  // plaintext entries, which did not change), new ts + HMAC.
  const lastEntry = JSON.parse(auditLines[auditLines.length - 1].plaintext);
  await writeAuditAnchor(auditFile, hashEntry(lastEntry), auditLines.length);
} else if (anchorExists) {
  // Empty audit log with a stale anchor: drop the anchor.
  await unlink(auditAnchorFile).catch(() => {});
}

// --- step 3: full verification pass under the NEW key ------------------------

let verification = null;
let verificationError = null;
try {
  const log = new AuditLog(auditFile);
  verification = await log.verify();
} catch (error) {
  verificationError = error;
}

const recheckFailures = [];
for (const record of recordFiles) {
  try {
    JSON.parse(decryptString((await readFile(record.file, 'utf8')).trim()));
  } catch (error) {
    recheckFailures.push(`${path.relative(resolvedDataDir, record.file)}: ${error.message}`);
  }
}

if (verificationError || recheckFailures.length > 0 || verification?.valid !== true) {
  console.error('rotate-key: post-rotation verification FAILED');
  if (verificationError) {
    console.error(`  - audit: ${verificationError.message}`);
  }
  if (verification) {
    console.error(`  - audit chain: ${JSON.stringify(verification)}`);
  }
  for (const failure of recheckFailures) {
    console.error(`  - ${failure}`);
  }
  console.error('  The data is now encrypted under the NEW key; PA_NEW_KEY is required from now on.');
  process.exit(1);
}

console.log(
  `rotate-key: rotated ${recordFiles.length} record(s) + ${auditLines.length} audit line(s);` +
    ` audit chain valid (count=${verification.count}, anchor=${verification.anchor})`,
);
console.log('rotate-key: OK — the new key is the only key that can read this data now');