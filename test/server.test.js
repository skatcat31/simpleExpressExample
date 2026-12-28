import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-server-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';

let startServer;

before(async () => {
  ({ startServer } = await import('../index.js'));
});

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

test('startServer starts the Express app and logs its port', async () => {
  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));

  let server;
  try {
    server = startServer(0);
    await new Promise((resolve) => server.once('listening', resolve));
    assert.equal(typeof server.address, 'function');
    const address = server.address();
    assert.equal(typeof address.port, 'number');
    assert.ok(address.port > 0);
    assert.deepEqual(logs, ['Petstore listening on http://localhost:0']);

    const response = await fetch(`http://127.0.0.1:${address.port}/openapi.json`);
    assert.equal(response.status, 200);
    const spec = await response.json();
    assert.match(spec.openapi, /^3\.0\.\d+$/);
  } finally {
    console.log = originalLog;
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
