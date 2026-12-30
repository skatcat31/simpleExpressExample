import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hashPassword } from './passwords.js';

export const COLLECTION_NAMES = ['pets', 'orders', 'users', 'sessions'];

const SEED_PETS = [
  {
    id: 1,
    name: 'doggie',
    category: { id: 1, name: 'Dogs' },
    photoUrls: ['https://example.com/photos/doggie.jpg'],
    tags: [{ id: 1, name: 'friendly' }],
    status: 'available',
  },
  {
    id: 2,
    name: 'Whiskers',
    category: { id: 2, name: 'Cats' },
    photoUrls: ['https://example.com/photos/whiskers.jpg'],
    tags: [{ id: 2, name: 'indoor' }],
    status: 'pending',
  },
  {
    id: 3,
    name: 'Polly',
    category: { id: 3, name: 'Birds' },
    photoUrls: ['https://example.com/photos/polly.jpg'],
    tags: [{ id: 3, name: 'talkative' }],
    status: 'sold',
  },
];

const SEED_ORDERS = [
  {
    id: 1,
    petId: 1,
    quantity: 1,
    shipDate: '2026-12-28T00:00:00.000Z',
    status: 'placed',
    complete: false,
  },
];

const SEED_USERS = [
  {
    id: 1,
    username: 'user1',
    firstName: 'Test',
    lastName: 'User',
    email: 'user1@example.com',
    password: 'password',
    phone: '555-0100',
    userStatus: 1,
  },
  {
    id: 2,
    username: 'theUser',
    firstName: 'John',
    lastName: 'James',
    email: 'john@email.com',
    password: '12345',
    phone: '12345',
    userStatus: 1,
  },
];

// Record keys become filenames: traversal shapes ('.', '..', slashes, NUL)
// are rejected outright, and everything else is URL-encoded so usernames like
// "a/b" or "first last" map to one safe file.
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

  // Seeding is gated on data/ not existing beforehand, so restarts never
  // overwrite live records (README: "Existing records are never overwritten
  // on restart"). Delete data/ to reset the demo.
  async init() {
    if (this.initialized) {
      return this;
    }

    const existed = await pathExists(this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    for (const collection of COLLECTION_NAMES) {
      await mkdir(this.collectionDir(collection), { recursive: true });
    }
    await mkdir(path.join(this.dataDir, 'uploads'), { recursive: true });

    if (!existed) {
      await this.seed();
      this.seeded = true;
    }

    this.initialized = true;
    return this;
  }

  async seed() {
    for (const pet of SEED_PETS) {
      await this.put('pets', String(pet.id), pet);
    }
    for (const order of SEED_ORDERS) {
      await this.put('orders', String(order.id), order);
    }
    for (const user of SEED_USERS) {
      const record = { ...user };
      record.password = await hashPassword(record.password);
      await this.put('users', record.username, record);
    }
  }

  async listKeys(collection) {
    const entries = await readdir(this.collectionDir(collection), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => decodeKey(entry.name))
      .sort((a, b) => a.localeCompare(b));
  }

  async entries(collection) {
    const keys = await this.listKeys(collection);
    const records = [];
    for (const key of keys) {
      const value = await this.get(collection, key);
      if (value !== undefined) {
        records.push({ key, value });
      }
    }
    // Stable display order: numeric id ascending when both records have
    // numeric ids, else key order. List endpoints must not depend on readdir
    // order.
    return records.sort((a, b) => {
      const aId = Number(a.value?.id);
      const bId = Number(b.value?.id);
      if (Number.isFinite(aId) && Number.isFinite(bId) && aId !== bId) {
        return aId - bId;
      }
      return a.key.localeCompare(b.key);
    });
  }

  async list(collection) {
    const entries = await this.entries(collection);
    return entries.map((entry) => entry.value);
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

  async has(collection, key) {
    return pathExists(this.recordPath(collection, key));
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

  // Simple max+1 allocator. Honest limitation: deleting the highest-id record
  // lets its id be reused, which is fine for a single-process demo store but
  // would need a durable counter in a multi-writer system.
  async nextId(collection) {
    const records = await this.list(collection);
    let max = 0;
    for (const record of records) {
      const id = Number(record?.id);
      if (Number.isFinite(id) && id > max) {
        max = id;
      }
    }
    return max + 1;
  }

  async saveUpload(petId, data) {
    const safePetId = encodeKey(String(petId));
    const uploadDir = path.join(this.dataDir, 'uploads', safePetId);
    await mkdir(uploadDir, { recursive: true });
    const fileName = randomUUID();
    await writeFile(path.join(uploadDir, fileName), data);
    return {
      fileName,
      relativePath: path.posix.join('uploads', safePetId, fileName),
    };
  }
}

const store = new FileStore();
await store.init();

export default store;
