// File-backed encrypted store. One JSON record per entity under data/,
// encrypted at rest with AES-256-GCM (see plugins/crypto.js). Writes are
// atomic (temp file + rename). Seeding happens once, on first start, into a
// fresh data directory; delete data/ to re-seed.
//
// Link/span/participation records are SEED-ONLY by design: no endpoint
// mutates them. Tests mutate the store directly to prove that the
// per-request identity re-verification reacts to changes.

import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decryptString, encryptString, requireKey } from './crypto.js';
import { hashPassword } from './passwords.js';
import { DEMO_PASSWORD, buildSeedRecords } from '../lib/seed-data.js';

export const COLLECTION_NAMES = [
  'organizations',
  'providers',
  'providerOfficeLinks',
  'members',
  'plans',
  'planProducts',
  'planParticipations',
  'paySpans',
  'accounts',
  'claims',
  'claimResponses',
  'subscriptions',
  'tasks',
  'questionnaires',
  'revokedTokens',
];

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

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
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
    this.seeded = false;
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

    // Fail closed: never create or serve data without an encryption key.
    requireKey();

    const existed = await pathExists(this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    for (const collection of COLLECTION_NAMES) {
      await mkdir(this.collectionDir(collection), { recursive: true });
    }

    if (!existed) {
      await this.seed();
      this.seeded = true;
    }

    this.initialized = true;
    return this;
  }

  // Seed dates are anchored at first start (buildSeedRecords defaults to this
  // process's SEED_DATES); deleting data/ re-anchors every window.
  async seed() {
    for (const [collection, records] of Object.entries(buildSeedRecords())) {
      for (const record of records) {
        const value = { ...record };
        if (collection === 'accounts') {
          value.passwordHash = await hashPassword(DEMO_PASSWORD);
        }
        await this.put(collection, String(value.id), value);
      }
    }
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
    return JSON.parse(decryptString(raw));
  }

  async has(collection, key) {
    return pathExists(this.recordPath(collection, key));
  }

  async put(collection, key, value) {
    const target = this.recordPath(collection, key);
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    // Encrypt the serialized record before it ever touches the disk.
    const contents = `${encryptString(JSON.stringify(value))}\n`;
    try {
      await writeFile(temp, contents, 'utf8');
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    return value;
  }

  async delete(collection, key) {
    try {
      await unlink(this.recordPath(collection, key));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }
}

const store = new FileStore();
await store.init();

export default store;