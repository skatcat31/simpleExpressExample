// Entry-point behavior (index.js): starts and serves when configured, and
// fails CLOSED with a friendly message when PA_ENC_KEY is missing.
//
// The child processes inherit NODE_V8_COVERAGE from c8, so their coverage of
// index.js (and everything they load) counts toward the report.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const ENTRY = path.join(import.meta.dirname, '..', 'index.js');
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-entry-'));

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

test('index.js serves the API on the configured PORT', async () => {
  const port = await freePort();
  const run = spawnEntry(
    { PORT: String(port), PA_ENC_KEY: randomBytes(32).toString('base64') },
    path.join(tmpRoot, 'ok'),
  );
  try {
    let healthy = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !healthy) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        healthy = res.status === 200;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    assert.ok(healthy, 'server did not become healthy in time');
    assert.match(run.output().stdout, /listening on http:\/\/localhost:/);

    const meta = await fetch(`http://127.0.0.1:${port}/fhir/R4/metadata`);
    assert.equal(meta.status, 200);
  } finally {
    run.child.kill('SIGTERM');
    await run.exited;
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

  const run = spawnEntry({ PA_ENC_KEY: randomBytes(32).toString('base64') }, path.join(tmpRoot, 'default'));
  try {
    let healthy = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !healthy) {
      try {
        const res = await fetch('http://127.0.0.1:3000/healthz');
        healthy = res.status === 200;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    assert.ok(healthy, 'server did not become healthy on port 3000 in time');
    assert.match(run.output().stdout, /listening on http:\/\/localhost:3000/);
  } finally {
    run.child.kill('SIGTERM');
    // Graceful shutdown exits cleanly (code 0) rather than dying by signal.
    assert.equal(await run.exited, 0);
  }
});

test('index.js fails closed without PA_ENC_KEY', async () => {
  const run = spawnEntry({ PORT: String(await freePort()) }, path.join(tmpRoot, 'nokey'));
  const code = await run.exited;
  assert.equal(code, 1);
  const { stderr } = run.output();
  assert.match(stderr, /failed to start/);
  assert.match(stderr, /PA_ENC_KEY/);
  assert.match(stderr, /openssl rand -base64 32/);
});