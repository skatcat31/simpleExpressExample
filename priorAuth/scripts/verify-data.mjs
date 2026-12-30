#!/usr/bin/env node
// scripts/verify-data.mjs — read-only data-integrity check (M7).
//
// Decrypt-probes every encrypted record (all store collections, the IdP
// signing key) and verifies the audit chain end to end, including the tail
// anchor comparison (truncation detection). Exit code 0 = everything
// verifiable under PA_ENC_KEY, 1 = any failure.
//
// Usage (stop the server first — the check is read-only, but a running
// server may legitimately append between probes):
//   PA_ENC_KEY=... DATA_DIR=... npm run verify-data

import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const dataDir = process.env.DATA_DIR;
if (typeof dataDir !== 'string' || dataDir.trim() === '') {
  console.error('verify-data: DATA_DIR must be set');
  process.exit(1);
}
if (typeof process.env.PA_ENC_KEY !== 'string' || process.env.PA_ENC_KEY.trim() === '') {
  console.error('verify-data: PA_ENC_KEY must be set');
  process.exit(1);
}
const resolvedDataDir = path.resolve(dataDir);
try {
  await access(resolvedDataDir);
} catch {
  console.error(`verify-data: DATA_DIR does not exist: ${resolvedDataDir}`);
  process.exit(1);
}

const { decryptString } = await import('../plugins/crypto.js');
// Importing store.js initializes the default store (idempotent mkdirs; it
// never seeds because the directory exists — checked above).
const { COLLECTION_NAMES } = await import('../plugins/store.js');

let probed = 0;
const failures = [];

// Decrypt-probe one encrypted record file.
async function probe(file) {
  probed += 1;
  try {
    const raw = await readFile(file, 'utf8');
    JSON.parse(decryptString(raw.trim()));
  } catch (error) {
    failures.push(`${path.relative(resolvedDataDir, file)}: ${error.message}`);
  }
}

for (const collection of COLLECTION_NAMES) {
  let files;
  try {
    files = await readdir(path.join(resolvedDataDir, collection));
  } catch (error) {
    if (error.code === 'ENOENT') {
      continue; // collection directory not created yet
    }
    throw error;
  }
  for (const name of files) {
    if (name.endsWith('.json')) {
      await probe(path.join(resolvedDataDir, collection, name));
    }
  }
}

// The IdP signing key is a record outside the collections.
try {
  const keyFiles = await readdir(path.join(resolvedDataDir, 'keys'));
  for (const name of keyFiles) {
    if (name.endsWith('.key')) {
      await probe(path.join(resolvedDataDir, 'keys', name));
    }
  }
} catch (error) {
  if (error.code !== 'ENOENT') {
    throw error;
  }
}

// Audit chain + tail anchor. The audit module's singleton loads at import
// time; a wrong key or corrupt line makes the import itself fail, which is
// reported as an audit failure rather than a stack trace.
let auditResult = null;
let auditLoadError = null;
try {
  const { AuditLog } = await import('../plugins/audit.js');
  const log = new AuditLog(path.join(resolvedDataDir, 'audit', 'audit.log.jsonl'));
  auditResult = await log.verify();
} catch (error) {
  auditLoadError = error;
}

if (failures.length > 0) {
  console.error(`verify-data: ${failures.length} record(s) failed to decrypt/parse:`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
}
if (auditLoadError) {
  console.error(`verify-data: audit log could not be loaded: ${auditLoadError.message}`);
} else {
  console.log(
    `verify-data: audit chain ${auditResult.valid ? 'valid' : 'INVALID'}` +
      ` (count=${auditResult.count}, anchor=${auditResult.anchor}, brokenAt=${auditResult.brokenAt})`,
  );
}
console.log(
  `verify-data: ${probed - failures.length}/${probed} records verified under PA_ENC_KEY`,
);

const ok =
  failures.length === 0 && !auditLoadError && auditResult !== null && auditResult.valid;
if (!ok) {
  console.error('verify-data: FAILED');
  process.exit(1);
}
console.log('verify-data: OK');