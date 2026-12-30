// Append-only, hash-chained audit log (HIPAA §164.312(b) audit controls).
//
// Every entry is {seq, ts, prevHash, actor, action, resourceType, resourceId,
// outcome}. The plaintext entry is hashed (SHA-256 over canonical JSON) and
// the hash links to the previous entry, so any tampering — reordering,
// editing, or deleting lines — breaks verification. Entries are then
// encrypted with AES-256-GCM before being appended to
// data/audit/audit.log.jsonl, so the log is unreadable without PA_ENC_KEY.
//
// Forward-only chains cannot see tail truncation (dropping the last N lines
// leaves every remaining link intact), so after each append the log's head
// hash + count are pinned in an encrypted tail anchor (chain-head.json,
// next to the log): {headHash, count, ts, sig=HMAC-SHA256(head:count)}.
// verify() compares the recomputed chain head against the anchor, which
// makes truncation — and whole-log deletion — detectable. Honest limitation:
// an adversary holding PA_ENC_KEY can recompute and re-encrypt a forged
// anchor; the anchor raises the bar, it is not a hardware root of trust.
//
// Minimum necessary: entries carry identifiers only (actor sub, resource
// type/id, action, outcome) — never PHI values, never credentials.

import { createHash, createHmac, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decryptString, encryptString, requireKey } from './crypto.js';
import { resolveDataDir } from './store.js';

const GENESIS = createHash('sha256').update('prior-auth-audit-log-v1').digest('hex');
const ANCHOR_FILE = 'chain-head.json';

export function anchorPathFor(logFile) {
  return path.join(path.dirname(logFile), ANCHOR_FILE);
}

function canonicalJson(entry) {
  // Fixed key order => stable hash regardless of object property insertion
  // order at call sites.
  return JSON.stringify({
    seq: entry.seq,
    ts: entry.ts,
    prevHash: entry.prevHash,
    actor: entry.actor,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    outcome: entry.outcome,
  });
}

export function hashEntry(entry) {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

// Pin the chain head in the encrypted tail anchor (atomic write: temp file +
// rename). The HMAC is computed with PA_ENC_KEY, so a valid anchor requires
// key possession — same trust root as the encrypted log itself.
export async function writeAuditAnchor(logFile, headHash, count) {
  const target = anchorPathFor(logFile);
  const anchor = {
    headHash,
    count,
    ts: new Date().toISOString(),
    sig: createHmac('sha256', requireKey())
      .update(`${headHash}:${count}`)
      .digest('hex'),
  };
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${encryptString(JSON.stringify(anchor))}\n`, 'utf8');
  try {
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export class AuditLog {
  constructor(file) {
    this.file = file;
    this.queue = Promise.resolve();
    this.lastHash = GENESIS;
    this.count = 0;
    this.loaded = false;
  }

  async load() {
    if (this.loaded) {
      return this;
    }
    requireKey();
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      raw = '';
    }
    const lines = raw.split('\n').filter((line) => line !== '');
    for (const line of lines) {
      const entry = JSON.parse(decryptString(line));
      this.lastHash = hashEntry(entry);
      this.count = entry.seq;
    }
    this.loaded = true;
    return this;
  }

  // Serialize appends so concurrent requests cannot interleave a partial
  // write or fork the hash chain. Each step appends the line and then pins
  // the new head in the tail anchor; if the anchor write fails, the record's
  // promise rejects (loudly) — but the queue itself recovers, so one failed
  // write cannot poison every later record.
  record(input) {
    const step = async () => {
      await this.load();
      const entry = {
        seq: this.count + 1,
        ts: new Date().toISOString(),
        prevHash: this.lastHash,
        actor: input.actor ?? { sub: 'anonymous' },
        action: input.action ?? 'unknown',
        resourceType: input.resourceType ?? null,
        resourceId: input.resourceId ?? null,
        outcome: input.outcome ?? 'success',
      };
      await mkdir(path.dirname(this.file), { recursive: true });
      await appendFile(this.file, `${encryptString(JSON.stringify(entry))}\n`, 'utf8');
      this.lastHash = hashEntry(entry);
      this.count = entry.seq;
      await writeAuditAnchor(this.file, this.lastHash, this.count);
      return entry;
    };
    const result = this.queue.then(step, step);
    this.queue = result.catch(() => {});
    return result;
  }

  // Read and authenticate the tail anchor. Returns null when absent,
  // 'corrupt' when unreadable/unparseable/unsigned-matching, else the anchor
  // object. A corrupt anchor is treated as a failed verification (fail
  // closed) — deleting or corrupting it must never hide a truncated log.
  async readAnchor() {
    let raw;
    try {
      raw = await readFile(anchorPathFor(this.file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
    try {
      const anchor = JSON.parse(decryptString(raw.trim()));
      if (
        typeof anchor?.headHash !== 'string' ||
        !Number.isSafeInteger(anchor?.count) ||
        anchor.count < 0 ||
        typeof anchor?.ts !== 'string' ||
        anchor.sig !== createHmac('sha256', requireKey()).update(`${anchor.headHash}:${anchor.count}`).digest('hex')
      ) {
        return 'corrupt';
      }
      return anchor;
    } catch {
      return 'corrupt';
    }
  }

  // Verify the chain end to end AND the tail against the anchor. Returns
  // {valid, count, brokenAt, anchor} where anchor is one of:
  //   'ok'       — anchor present and matches the recomputed chain head;
  //   'missing'  — no anchor (legacy log or deleted anchor): the chain is
  //                verified, but truncation cannot be ruled out;
  //   'mismatch' — anchor disagrees with the chain (truncation, rollback,
  //                or a stale anchor after a crash between append and pin);
  //   'corrupt'  — anchor present but unreadable/unsigned-matching;
  //   'skipped'  — the chain itself broke first; the anchor was not consulted.
  async verify() {
    requireKey();
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      raw = '';
    }
    const lines = raw.split('\n').filter((line) => line !== '');
    let prevHash = GENESIS;
    for (let i = 0; i < lines.length; i += 1) {
      let entry;
      try {
        entry = JSON.parse(decryptString(lines[i]));
      } catch {
        return { valid: false, count: i, brokenAt: i, anchor: 'skipped' };
      }
      // Chain integrity: sequence must be contiguous and prevHash must link
      // to the hash of the previous entry.
      if (entry.seq !== i + 1 || entry.prevHash !== prevHash) {
        return { valid: false, count: i, brokenAt: i, anchor: 'skipped' };
      }
      prevHash = hashEntry(entry);
    }

    // Chain intact: pin-check against the tail anchor so tail truncation
    // (invisible to forward-only links) is detected.
    const anchor = await this.readAnchor();
    if (anchor === null) {
      return { valid: true, count: lines.length, brokenAt: null, anchor: 'missing' };
    }
    if (anchor === 'corrupt') {
      return { valid: false, count: lines.length, brokenAt: null, anchor: 'corrupt' };
    }
    if (anchor.headHash !== prevHash || anchor.count !== lines.length) {
      // Truncated log: every line that exists is intact, but the log ends
      // early — brokenAt points at the first missing line. Log ahead of the
      // anchor (crash between append and pin): brokenAt points at the anchor.
      const brokenAt = lines.length < anchor.count ? lines.length : anchor.count;
      return { valid: false, count: lines.length, brokenAt, anchor: 'mismatch' };
    }
    return { valid: true, count: lines.length, brokenAt: null, anchor: 'ok' };
  }
}

const audit = new AuditLog(path.join(resolveDataDir(), 'audit', 'audit.log.jsonl'));
await audit.load();

export default audit;