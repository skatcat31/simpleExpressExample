// Entry-point tests: spawn index.js as a child process (the way `npm start`
// runs it). Under c8, the children inherit NODE_V8_COVERAGE, so their
// coverage of index.js (and everything they load) counts toward the report.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const ENTRY = path.join(import.meta.dirname, '..', 'index.js');
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'confschedule-entry-'));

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

async function isPortInUse(port) {
  const server = createServer();
  const canBind = await new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => resolve(true));
  });
  if (canBind) {
    // The port is free; release it so the app under test can bind it.
    await new Promise((resolve) => server.close(resolve));
  }
  return !canBind;
}

function spawnEntry(env) {
  const childEnv = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    ...env,
  };
  // Inherit the coverage instrumentation so c8 counts the child's coverage.
  if (process.env.NODE_V8_COVERAGE) {
    childEnv.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  }
  return spawn(process.execPath, [ENTRY], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Resolve once the child's output contains `text`; reject if it exits first.
function waitForOutput(child, text) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for "${text}". Output so far:\n${buffer}`));
    }, 15000);
    const onData = (chunk) => {
      buffer += chunk;
      if (buffer.includes(text)) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.stderr.off('data', onData);
        resolve(buffer);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Child exited early with code ${code}. Output:\n${buffer}`));
    });
  });
}

test('index.js boots the app and serves on PORT', async (t) => {
  const dataDir = path.join(tmpRoot, 'serve-data');
  const port = await freePort();
  const child = spawnEntry({
    PORT: String(port),
    DATA_DIR: dataDir,
    CONFSCHEDULE_ORGANIZER_KEY: 'entry-key',
  });
  t.after(() => child.kill('SIGTERM'));

  await waitForOutput(child, 'listening on http://localhost:');
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Upcoming conferences/);

  child.kill('SIGTERM');
});

test('index.js falls back to port 3000 when PORT is unset', async (t) => {
  if (await isPortInUse(3000)) {
    t.skip('port 3000 is in use');
    return;
  }
  const dataDir = path.join(tmpRoot, 'fallback-data');
  const child = spawnEntry({ DATA_DIR: dataDir, CONFSCHEDULE_ORGANIZER_KEY: 'entry-key' });
  t.after(() => child.kill('SIGTERM'));

  await waitForOutput(child, 'listening on http://localhost:3000');
  const response = await fetch('http://127.0.0.1:3000/');
  assert.equal(response.status, 200);

  child.kill('SIGTERM');
});

test('index.js fails with a clear message when DATA_DIR is unusable', async () => {
  // DATA_DIR pointing at a regular file: the store cannot create its
  // directory, startup fails, and the process exits 1 with guidance.
  const blocker = path.join(tmpRoot, 'blocker');
  await writeFile(blocker, 'not a directory', 'utf8');
  const child = spawnEntry({ DATA_DIR: blocker });

  const exitCode = await new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('exit', (code) => resolve({ code, stderr }));
    child.once('error', reject);
  });
  assert.equal(exitCode.code, 1);
  assert.match(exitCode.stderr, /confschedule failed to start/);
  assert.match(exitCode.stderr, /Check DATA_DIR/);
});