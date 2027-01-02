// Entry-point behavior (index.js): boots and serves the full API, warns
// when SHIPTRACK_API_KEY is missing (management then fails closed), and
// fails loudly when it cannot start at all.
//
// The child processes inherit NODE_V8_COVERAGE from c8, so their coverage of
// index.js (and everything they load) counts toward the report. This file is
// also the automated version of the manual boot-smoke gate: create a parcel,
// scan it to delivered, look it up publicly (JSON + /t HTML), and watch a
// webhook fire against a local receiver.
//
// Two robustness notes for the spawned server:
//   - every request sends `connection: close`, so no keep-alive sockets are
//     left lingering on SIGTERM (server.close() waits for open connections);
//   - stopServer() bounds the graceful-shutdown wait and SIGKILLs a server
//     that ignores SIGTERM, so a shutdown bug fails fast instead of hanging
//     the suite.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { startReceiver, waitFor } from './helpers.js';

const ENTRY = path.join(import.meta.dirname, 'index.js');
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'shiptrack-entry-'));

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function spawnEntry(env, tmpDir) {
  const childEnv = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    DATA_DIR: path.join(tmpDir, 'data'),
    ...env,
  };
  // Inherit the coverage instrumentation so c8 counts the child's coverage.
  if (process.env.NODE_V8_COVERAGE) {
    childEnv.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  }
  const child = spawn(process.execPath, [ENTRY], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk.toString()));
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()));
  return {
    child,
    output: () => ({ stdout: stdout.join(''), stderr: stderr.join('') }),
    exited: new Promise((resolve) => child.once('exit', (code) => resolve(code))),
  };
}

// Request against the spawned server. `connection: close` keeps the server
// from holding keep-alive sockets open past the response.
function hit(target, init = {}) {
  return fetch(target, {
    ...init,
    headers: { ...(init.headers ?? {}), connection: 'close' },
  });
}

// Stop the spawned server and return its exit code. Graceful shutdown is
// expected to be clean (code 0); a server that ignores SIGTERM is SIGKILLed
// after the grace period so the failure is loud but never a hang.
async function stopServer(run) {
  run.child.kill('SIGTERM');
  const grace = new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 10_000);
    timer.unref();
  });
  const outcome = await Promise.race([run.exited, grace]);
  if (outcome === 'timeout') {
    run.child.kill('SIGKILL');
    await run.exited;
    return null;
  }
  return outcome;
}

async function waitUntilUp(baseUrl, deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const res = await hit(`${baseUrl}/t`);
      if (res.status === 200) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not come up in time');
}

test('index.js boots and serves the full lifecycle, including a webhook delivery', async () => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const apiKey = 'spawn-test-key';
  const run = spawnEntry({ PORT: String(port), SHIPTRACK_API_KEY: apiKey }, path.join(tmpRoot, 'ok'));
  const receiver = await startReceiver();
  try {
    await waitUntilUp(baseUrl);
    assert.match(run.output().stdout, /listening on http:\/\/localhost:/);

    // Subscribe before creating anything: creation itself is a status change.
    const subscription = await hit(`${baseUrl}/webhooks/subscriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${receiver.baseUrl}/hook` }),
    });
    assert.equal(subscription.status, 201);

    // Create a parcel with the key.
    const created = await hit(`${baseUrl}/parcels`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ recipient: 'Grace Hopper' }),
    });
    assert.equal(created.status, 201);
    const { parcel } = await created.json();
    assert.match(parcel.trackingNumber, /^ST-[0-9A-F]{10}$/);

    // The creation fan-out fires (no filter = everything).
    await waitFor(() => receiver.received.length >= 1);
    assert.equal(receiver.received[0].body.event, 'label_created');

    // Append scans through to delivered.
    for (const code of ['in_transit', 'out_for_delivery', 'delivered']) {
      const scan = await hit(`${baseUrl}/events`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ trackingNumber: parcel.trackingNumber, code }),
      });
      assert.equal(scan.status, 201);
    }
    await waitFor(() => receiver.received.length >= 4);

    // Public JSON lookup: status + timeline.
    const lookup = await hit(`${baseUrl}/parcels/${parcel.trackingNumber}`);
    assert.equal(lookup.status, 200);
    const tracking = await lookup.json();
    assert.equal(tracking.parcel.status, 'delivered');
    assert.equal(tracking.timeline.length, 4);
    assert.deepEqual(
      tracking.timeline.map((event) => event.code),
      ['label_created', 'in_transit', 'out_for_delivery', 'delivered'],
    );

    // Public HTML result page.
    const page = await hit(`${baseUrl}/t/${parcel.trackingNumber}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    const html = await page.text();
    assert.ok(html.includes(parcel.trackingNumber));
    assert.ok(html.includes('delivered'));

    // Unknown path: the standard error body shape (authenticated; without
    // the key the same request would answer 401 first).
    const missingUnauthenticated = await hit(`${baseUrl}/nope`);
    assert.equal(missingUnauthenticated.status, 401);
    const missing = await hit(`${baseUrl}/nope`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'not_found');
  } finally {
    // Graceful shutdown exits cleanly (code 0) rather than dying by signal.
    assert.equal(await stopServer(run), 0);
    await receiver.close();
  }
});

test('index.js warns and fails closed when SHIPTRACK_API_KEY is missing', async () => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const run = spawnEntry({ PORT: String(port) }, path.join(tmpRoot, 'nokey'));
  try {
    await waitUntilUp(baseUrl);
    // The warning goes to stderr (console.warn); it fires before the first
    // request, so it is already there once the server is up.
    const { stderr } = run.output();
    assert.match(stderr, /SHIPTRACK_API_KEY is not set/);

    // Public tracking still works.
    const form = await hit(`${baseUrl}/t`);
    assert.equal(form.status, 200);

    // Management fails closed.
    const created = await hit(`${baseUrl}/parcels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(created.status, 401);
    assert.equal((await created.json()).error.code, 'unauthorized');
  } finally {
    assert.equal(await stopServer(run), 0);
  }
});

test('index.js falls back to port 3000 when PORT is unset', async (t) => {
  // Skip when port 3000 is already taken (the fallback is only observable
  // on the default port).
  const probe = createServer();
  const busy = await new Promise((resolve) => {
    probe.once('error', () => resolve(true));
    probe.listen(3000, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
  if (busy) {
    t.skip('port 3000 is busy');
    return;
  }

  const run = spawnEntry({ SHIPTRACK_API_KEY: 'fallback-key' }, path.join(tmpRoot, 'default'));
  try {
    await waitUntilUp('http://127.0.0.1:3000');
    assert.match(run.output().stdout, /listening on http:\/\/localhost:3000/);
  } finally {
    assert.equal(await stopServer(run), 0);
  }
});

test('index.js fails loudly when the data directory cannot be created', async () => {
  // DATA_DIR pointing inside a regular file makes the store's mkdir fail at
  // import time, which surfaces as the friendly "failed to start" path.
  const blocker = path.join(tmpRoot, 'not-a-dir');
  await writeFile(blocker, 'x');
  const run = spawnEntry(
    { PORT: String(await freePort()), DATA_DIR: path.join(blocker, 'data'), SHIPTRACK_API_KEY: 'k' },
    path.join(tmpRoot, 'bad-dir'),
  );
  const code = await run.exited;
  assert.equal(code, 1);
  assert.match(run.output().stderr, /failed to start/);
});