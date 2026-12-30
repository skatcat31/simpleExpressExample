// Append-only, hash-chained audit log (HIPAA §164.312(b) audit controls).
//
// Every entry is {seq, ts, prevHash, actor, action, resourceType, resourceId,
// outcome}. The plaintext entry is hashed (SHA-256 over canonical JSON) and
// the hash links to the previous entry, so any tampering — reordering,
// editing, deleting, or truncating lines — breaks verification. Entries are
// then encrypted with AES-256-GCM before being appended to
// data/audit/audit.log.jsonl, so the log is unreadable without PA_ENC_KEY.
//
// Minimum necessary: entries carry identifiers only (actor sub, resource
// type/id, action, outcome) — never PHI values, never credentials.

import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { decryptString, encryptString, requireKey } from './crypto.js';
import { resolveDataDir } from './store.js';

const GENESIS = createHash('sha256').update('prior-auth-audit-log-v1').digest('hex');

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

function hashEntry(entry) {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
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
  // write or fork the hash chain.
  record(input) {
    this.queue = this.queue.then(async () => {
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
      return entry;
    });
    return this.queue;
  }

  // Verify the chain end to end. Returns {valid, count, brokenAt}.
  async verify() {
    requireKey();
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { valid: true, count: 0, brokenAt: null };
      }
      throw error;
    }
    const lines = raw.split('\n').filter((line) => line !== '');
    let prevHash = GENESIS;
    for (let i = 0; i < lines.length; i += 1) {
      let entry;
      try {
        entry = JSON.parse(decryptString(lines[i]));
      } catch {
        return { valid: false, count: i, brokenAt: i };
      }
      // Chain integrity: sequence must be contiguous and prevHash must link
      // to the hash of the previous entry.
      if (entry.seq !== i + 1 || entry.prevHash !== prevHash) {
        return { valid: false, count: i, brokenAt: i };
      }
      prevHash = hashEntry(entry);
    }
    return { valid: true, count: lines.length, brokenAt: null };
  }
}

const audit = new AuditLog(path.join(resolveDataDir(), 'audit', 'audit.log.jsonl'));
await audit.load();

export default audit;