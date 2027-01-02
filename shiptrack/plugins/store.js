// File-backed JSON store: one record per entity under data/, written
// atomically (temp file + rename). No seeding — shiptrack starts empty and
// callers (and the tests) create their own records through the API.
//
// Collections:
//   parcels        — keyed by tracking number (the public identifier)
//   events         — keyed by event id; every event records parcelId
//   subscriptions  — webhook subscriptions, keyed by subscription id
//   deliveries     — one record per webhook delivery attempt

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const COLLECTION_NAMES = ['parcels', 'events', 'subscriptions', 'deliveries'];

// Record keys become filenames: traversal shapes ('.', '..', slashes, NUL)
// are rejected outright, and everything else is URL-encoded so keys with
// awkward characters map to one safe file.
function encodeKey(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('Record key must be a non-empty string');
  }
  if (key === '.' || key === '..' || key.includes('/') || key.includes('\\') || key.includes('\0')) {
    throw new TypeError(`Invalid record key: ${key}`);
  }
  return encodeURIComponent(key);
}

function decodeKey(fileName) {
  return decodeURIComponent(fileName.slice(0, -'.json'.length));
}

function isCollection(collection) {
  return COLLECTION_NAMES.includes(collection);
}

export function resolveDataDir(explicitDir) {
  if (explicitDir) {
    return path.resolve(explicitDir);
  }
  if (process.env.DATA_DIR) {
    return path.resolve(process.env.DATA_DIR);
  }
  return path.resolve(import.meta.dirname, '..', 'data');
}

export class FileStore {
  constructor(dataDir = resolveDataDir()) {
    this.dataDir = path.resolve(dataDir);
    this.initialized = false;
  }

  collectionDir(collection) {
    if (!isCollection(collection)) {
      throw new TypeError(`Unknown collection: ${collection}`);
    }
    return path.join(this.dataDir, collection);
  }

  recordPath(collection, key) {
    return path.join(this.collectionDir(collection), `${encodeKey(key)}.json`);
  }

  async init() {
    if (this.initialized) {
      return this;
    }
    await mkdir(this.dataDir, { recursive: true });
    for (const collection of COLLECTION_NAMES) {
      await mkdir(this.collectionDir(collection), { recursive: true });
    }
    this.initialized = true;
    return this;
  }

  async listKeys(collection) {
    const entries = await readdir(this.collectionDir(collection), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => decodeKey(entry.name))
      .sort((a, b) => a.localeCompare(b));
  }

  async list(collection) {
    const keys = await this.listKeys(collection);
    const records = [];
    for (const key of keys) {
      const value = await this.get(collection, key);
      if (value !== undefined) {
        records.push(value);
      }
    }
    return records;
  }

  async get(collection, key) {
    let raw;
    try {
      raw = await readFile(this.recordPath(collection, key), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    return JSON.parse(raw);
  }

  // Atomic write: unique temp file in the same directory, then rename.
  // rename is atomic on POSIX filesystems, so a reader never observes a
  // half-written record; the pid+uuid temp name avoids cross-process
  // collisions.
  async put(collection, key, value) {
    const target = this.recordPath(collection, key);
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    const contents = `${JSON.stringify(value, null, 2)}\n`;
    try {
      await writeFile(temp, contents, 'utf8');
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    return value;
  }
}

const store = new FileStore();
await store.init();

export default store;