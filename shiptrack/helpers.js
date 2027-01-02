// Shared test support. Each test file runs in its own process (node --test),
// so environment setup here is process-local and safe. Env must be set
// BEFORE importing app.js (the store plugin initializes at import time),
// which is why bootApp is a function, not module top level.

import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { whenQueueIdle } from './routes/webhooks/webhooks.service.js';

export const TEST_API_KEY = 'test-api-key';

// Boot the app with a fresh data dir and an ephemeral-port server.
export async function bootApp(options = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'shiptrack-test-'));
  process.env.DATA_DIR = path.join(tmpRoot, 'data');
  process.env.SHIPTRACK_API_KEY = options.apiKey ?? TEST_API_KEY;
  process.env.NODE_ENV = 'test';
  // Short delivery backoff so retry tests stay fast.
  process.env.SHIPTRACK_WEBHOOK_BACKOFF_MS = String(options.webhookBackoffMs ?? 10);

  const { app } = await import('./app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const store = (await import('./plugins/store.js')).default;

  return {
    app,
    server,
    baseUrl,
    store,
    apiKey: process.env.SHIPTRACK_API_KEY,
    tmpRoot,
    async cleanup() {
      // Drain background webhook deliveries before tearing the data dir
      // down — delivery jobs write to the store as they complete.
      await whenQueueIdle();
      const closed = new Promise((resolve) => server.close(resolve));
      // Drop keep-alive sockets from fetch() so close completes promptly.
      server.closeAllConnections?.();
      await closed;
      await rm(tmpRoot, { recursive: true, force: true });
    },
  };
}

// One request helper for both surfaces: returns status, parsed JSON (or
// null), the raw text (HTML pages), and the response headers.
export async function request(baseUrl, target, { apiKey, method = 'GET', body, headers = {}, redirect = 'follow' } = {}) {
  const finalHeaders = { ...headers };
  if (apiKey) {
    finalHeaders.authorization = `Bearer ${apiKey}`;
  }
  if (body !== undefined) {
    finalHeaders['content-type'] ??= 'application/json';
  }
  const response = await fetch(`${baseUrl}${target}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // HTML or empty body; tests assert on text/status/headers instead.
  }
  return { status: response.status, json, text, headers: response.headers };
}

// Create a parcel through the API (used by the events/webhooks/track tests).
export async function makeParcel(baseUrl, apiKey, body = {}) {
  const response = await request(baseUrl, '/parcels', { apiKey, method: 'POST', body });
  if (response.status !== 201 || !response.json?.parcel) {
    throw new Error(`Parcel creation failed: ${response.status} ${response.text}`);
  }
  return response.json.parcel;
}

// A tiny local HTTP receiver for webhook delivery tests. `behavior` is
// called per request (1-based) and may return { status } to respond with;
// the default response is 200. Everything received is recorded.
export async function startReceiver(options = {}) {
  const received = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        // Not JSON; recorded as null.
      }
      received.push({ method: req.method, url: req.url, body });
      const behavior = options.behavior ?? (() => ({}));
      const outcome = behavior(received.length) ?? {};
      if (outcome.hang) {
        // Never respond — deliveries to this receiver time out.
        return;
      }
      res.statusCode = outcome.status ?? 200;
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    received,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
      await closed;
    },
  };
}

// Poll `predicate` until it returns a truthy value; throws on timeout.
export async function waitFor(predicate, { timeout = 5000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await predicate();
    if (value) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}