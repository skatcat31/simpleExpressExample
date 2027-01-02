// Shared test support. Each test file runs in its own process (node --test),
// so environment setup here is process-local and safe.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const ORGANIZER_KEY = 'test-organizer-key';

// Boot the app with a fresh data dir and an ephemeral-port server.
// Environment must be set BEFORE importing app.js (plugins initialize at
// import time), which is why this is a function, not module top level.
export async function bootApp(options = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'confschedule-test-'));
  process.env.DATA_DIR = path.join(tmpRoot, 'data');
  process.env.NODE_ENV = 'test';
  process.env.CONFSCHEDULE_ORGANIZER_KEY = options.organizerKey ?? ORGANIZER_KEY;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    process.env[key] = value;
  }

  const { app } = await import('../app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const store = (await import('../plugins/store.js')).default;

  return {
    app,
    server,
    baseUrl,
    store,
    tmpRoot,
    async cleanup() {
      await new Promise((resolve) => server.close(resolve));
      await rm(tmpRoot, { recursive: true, force: true });
    },
  };
}

// GET a page and return its status + HTML body.
export async function getPage(baseUrl, target) {
  const response = await fetch(`${baseUrl}${target}`);
  return { status: response.status, html: await response.text(), headers: response.headers };
}

// POST a urlencoded form. Redirects are NOT followed by default, so tests
// can assert the 302 + Location; pass { redirect: 'follow' } to chase them.
export async function postForm(baseUrl, target, fields, { redirect = 'manual' } = {}) {
  const response = await fetch(`${baseUrl}${target}`, {
    method: 'POST',
    redirect,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, html: await response.text(), headers: response.headers };
}

// POST JSON (or nothing) and parse a JSON answer when present.
export async function postJson(baseUrl, target, { headers = {}, body } = {}) {
  const response = await fetch(`${baseUrl}${target}`, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    // Empty or non-JSON body; tests assert on status instead.
  }
  return { status: response.status, json, headers: response.headers };
}