// Audit tail-anchor (M7): every append pins the chain head in an encrypted
// anchor (chain-head.json) so tail truncation — invisible to forward-only
// hash chains — becomes detectable. Also covers the data tooling end to end:
// rotate-key re-encrypts every record under a new PA_ENC_KEY (child process,
// so the test process never switches its own key), and verify-data confirms
// the round trip.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { bootApp, demoTokens, request } from './helpers.js';

const REPO = path.resolve(import.meta.dirname, '..');

let env;
let auditFile;
let anchorFile;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  await demoTokens(env.baseUrl); // token issuance is audited → count >= 1
  auditFile = path.join(process.env.DATA_DIR, 'audit', 'audit.log.jsonl');
  anchorFile = path.join(process.env.DATA_DIR, 'audit', 'chain-head.json');
});

after(async () => {
  await env.cleanup();
});

async function baseline() {
  const result = await env.audit.verify();
  assert.equal(result.valid, true);
  assert.equal(result.anchor, 'ok');
  assert.ok(result.count >= 1);
  return result;
}

test('a running server pins its chain head in an encrypted anchor', async () => {
  const base = await baseline();
  const raw = await readFile(anchorFile, 'utf8');
  assert.ok(raw.length > 0);
  // Encrypted at rest: the v1 envelope, nothing readable.
  assert.match(raw, /^v1\./);
  assert.ok(!raw.includes('headHash'));
});

test('tail truncation is detected by the anchor', async () => {
  const base = await baseline();
  const original = await readFile(auditFile, 'utf8');
  const lines = original.split('\n').filter(Boolean);
  await writeFile(auditFile, `${lines.slice(0, -1).join('\n')}\n`, 'utf8');
  try {
    const result = await env.audit.verify();
    // The forward-only chain alone cannot see this; the anchor does.
    assert.equal(result.valid, false);
    assert.equal(result.anchor, 'mismatch');
    assert.equal(result.count, base.count - 1);
    assert.equal(result.brokenAt, base.count - 1); // the first missing line
  } finally {
    await writeFile(auditFile, original, 'utf8');
  }
  const restored = await baseline();
  assert.equal(restored.count, base.count);
});

test('whole-log deletion is detected by the anchor', async () => {
  const base = await baseline();
  await rename(auditFile, `${auditFile}.bak`);
  try {
    const result = await env.audit.verify();
    assert.equal(result.valid, false);
    assert.equal(result.anchor, 'mismatch');
    assert.equal(result.count, 0);
    assert.equal(result.brokenAt, 0);
  } finally {
    await rename(`${auditFile}.bak`, auditFile);
  }
  await baseline();
});

test('a missing anchor degrades to chain-only verification', async () => {
  const base = await baseline();
  await rename(anchorFile, `${anchorFile}.bak`);
  try {
    const result = await env.audit.verify();
    assert.equal(result.valid, true);
    assert.equal(result.count, base.count);
    assert.equal(result.brokenAt, null);
    assert.equal(result.anchor, 'missing');
  } finally {
    await rename(`${anchorFile}.bak`, anchorFile);
  }
  await baseline();
});

test('a corrupt anchor fails closed', async () => {
  const base = await baseline();
  const original = await readFile(anchorFile, 'utf8');
  const flipped =
    original[0] === 'A' ? `B${original.slice(1)}` : `A${original.slice(1)}`;
  await writeFile(anchorFile, flipped, 'utf8');
  try {
    const result = await env.audit.verify();
    assert.equal(result.valid, false);
    assert.equal(result.anchor, 'corrupt');
    assert.equal(result.brokenAt, null);
    assert.equal(result.count, base.count);
  } finally {
    await writeFile(anchorFile, original, 'utf8');
  }
  await baseline();
});

test('an anchor with a valid envelope but bad shape/sig is corrupt', async () => {
  const { encryptString } = await import('../plugins/crypto.js');
  const base = await baseline();
  const original = await readFile(anchorFile, 'utf8');
  // Decrypts fine under PA_ENC_KEY, but the signature does not match the
  // contents — a forged or corrupted anchor must fail closed.
  const forged = encryptString(
    JSON.stringify({
      headHash: 'a'.repeat(64),
      count: base.count,
      ts: new Date().toISOString(),
      sig: 'b'.repeat(64),
    }),
  );
  await writeFile(anchorFile, `${forged}\n`, 'utf8');
  try {
    const result = await env.audit.verify();
    assert.equal(result.valid, false);
    assert.equal(result.anchor, 'corrupt');
    assert.equal(result.brokenAt, null);
  } finally {
    await writeFile(anchorFile, original, 'utf8');
  }
  await baseline();
});

test('a non-ENOENT anchor read error propagates from verify()', async () => {
  const { AuditLog } = await import('../plugins/audit.js');
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-anchor-eisdir-'));
  try {
    const logFile = path.join(tmpRoot, 'audit.jsonl');
    await writeFile(logFile, ''); // empty log exists
    // Anchor path occupied by a directory: readFile throws EISDIR (not
    // ENOENT), which must propagate rather than masquerade as "no anchor".
    await mkdir(path.join(tmpRoot, 'chain-head.json'), { recursive: true });
    const log = new AuditLog(logFile);
    await assert.rejects(() => log.verify());
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('a lagging anchor is a mismatch and self-heals on the next record', async () => {
  const base = await baseline();
  const { writeAuditAnchor, hashEntry } = await import('../plugins/audit.js');
  const { decryptString } = await import('../plugins/crypto.js');
  const raw = await readFile(auditFile, 'utf8');
  const lastLine = raw.trim().split('\n').at(-1);
  const lastEntry = JSON.parse(decryptString(lastLine));
  // Simulate a crash between appending and pinning: the log is one ahead.
  await writeAuditAnchor(auditFile, hashEntry(lastEntry), base.count - 1);
  const lagged = await env.audit.verify();
  assert.equal(lagged.valid, false);
  assert.equal(lagged.anchor, 'mismatch');
  assert.equal(lagged.brokenAt, base.count - 1); // the anchor lags here

  // The next audited event appends and re-pins: the mismatch self-heals.
  const trigger = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'dr.foster', password: 'demo-password' },
  });
  assert.equal(trigger.status, 200); // token.issued is audited
  const healed = await env.audit.verify();
  assert.equal(healed.valid, true);
  assert.equal(healed.anchor, 'ok');
  assert.equal(healed.count, base.count + 1);
});

test('a failed record write rejects loudly but does not poison the queue', async (t) => {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) {
    t.skip('chmod-based write failures do not apply to root');
    return;
  }
  const { AuditLog } = await import('../plugins/audit.js');
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-anchor-'));
  const logFile = path.join(tmpRoot, 'audit', 'audit.jsonl');
  const log = new AuditLog(logFile);
  await log.record({ action: 'fixture.first' });
  assert.equal((await log.verify()).count, 1);

  const auditDir = path.dirname(logFile);
  try {
    // Make the directory read-only: the append itself succeeds (the file is
    // already writable), but the anchor write fails — so the record rejects
    // loudly while the log sits one line ahead of its anchor.
    await chmod(auditDir, 0o555);
    await assert.rejects(() => log.record({ action: 'fixture.anchor-failure' }));
  } finally {
    await chmod(auditDir, 0o755);
  }
  // ...but the queue recovers: the next record appends cleanly (seq 3) and
  // re-pins the anchor, healing the lag.
  await log.record({ action: 'fixture.third' });
  const result = await log.verify();
  assert.equal(result.count, 3);
  assert.equal(result.valid, true);
  assert.equal(result.anchor, 'ok');
  await rm(tmpRoot, { recursive: true, force: true });
});

// --- rotate-key / verify-data round trip (child processes) -------------------

test('rotate-key re-encrypts everything and verify-data confirms the round trip', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-rotate-'));
  const dataDir = path.join(tmpRoot, 'data');
  await mkdir(dataDir, { recursive: true });

  // Fixture: records + a three-line audit chain (+ anchor) under the current
  // key, and a signing-key record.
  const { FileStore } = await import('../plugins/store.js');
  const store = new FileStore(dataDir);
  await store.init(); // the directory exists → no seeding
  await store.put('claims', 'claim-rotate-1', { resourceType: 'Claim', id: 'claim-rotate-1' });
  await store.put('accounts', 'acct-rotate-1', { username: 'rotate-me' });

  const { AuditLog } = await import('../plugins/audit.js');
  const fixtureAudit = new AuditLog(path.join(dataDir, 'audit', 'audit.log.jsonl'));
  await fixtureAudit.record({ action: 'fixture.one' });
  await fixtureAudit.record({ action: 'fixture.two' });
  await fixtureAudit.record({ action: 'fixture.three' });

  const { encryptString } = await import('../plugins/crypto.js');
  await mkdir(path.join(dataDir, 'keys'), { recursive: true });
  await writeFile(
    path.join(dataDir, 'keys', 'idp-signing.key'),
    `${encryptString(JSON.stringify({ kid: 'fixture-kid', publicJwk: { kty: 'EC' } }))}\n`,
    'utf8',
  );

  const keyA = process.env.PA_ENC_KEY;
  const keyB = randomBytes(32).toString('base64');
  const auditBefore = await readFile(path.join(dataDir, 'audit', 'audit.log.jsonl'), 'utf8');
  const recordBefore = await readFile(
    path.join(dataDir, 'claims', encodeURIComponent('claim-rotate-1') + '.json'),
    'utf8',
  );

  function run(script, args, overrides) {
    return spawnSync(process.execPath, [path.join(REPO, 'scripts', script), ...args], {
      cwd: REPO,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, DATA_DIR: dataDir, ...overrides },
    });
  }

  try {
    // A wrong old key aborts before writing anything.
    const wrong = run('rotate-key.mjs', [], {
      PA_ENC_KEY: randomBytes(32).toString('base64'),
      PA_NEW_KEY: keyB,
    });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /aborting/);

    // --dry-run verifies but writes nothing.
    const dry = run('rotate-key.mjs', ['--dry-run'], { PA_ENC_KEY: keyA, PA_NEW_KEY: keyB });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /--dry-run/);
    const stillKeyA = run('verify-data.mjs', [], { PA_ENC_KEY: keyA });
    assert.equal(stillKeyA.status, 0, stillKeyA.stderr);

    // The real rotation.
    const rotated = run('rotate-key.mjs', [], { PA_ENC_KEY: keyA, PA_NEW_KEY: keyB });
    assert.equal(rotated.status, 0, rotated.stderr);
    assert.match(rotated.stdout, /rotate-key: OK/);

    // Ciphertext actually changed.
    const auditAfter = await readFile(path.join(dataDir, 'audit', 'audit.log.jsonl'), 'utf8');
    const recordAfter = await readFile(
      path.join(dataDir, 'claims', encodeURIComponent('claim-rotate-1') + '.json'),
      'utf8',
    );
    assert.notEqual(auditAfter, auditBefore);
    assert.notEqual(recordAfter, recordBefore);

    // The new key verifies everything (records, signing key, chain, anchor);
    // the old key no longer reads anything.
    const underNew = run('verify-data.mjs', [], { PA_ENC_KEY: keyB });
    assert.equal(underNew.status, 0, underNew.stderr);
    assert.match(underNew.stdout, /audit chain valid \(count=3, anchor=ok/);
    const underOld = run('verify-data.mjs', [], { PA_ENC_KEY: keyA });
    assert.equal(underOld.status, 1);
    assert.match(underOld.stderr, /FAILED/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});