import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'petstore-rate-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.NODE_ENV = 'test';
// The limiter reads its budget at import time; keep it tiny for this file.
process.env.AUTH_RATE_LIMIT_MAX = '3';
process.env.AUTH_RATE_LIMIT_WINDOW_MS = '60000';

const { app } = await import('../app.js');

let server;
let baseUrl;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmpRoot, { recursive: true, force: true });
});

function request(target, options = {}) {
  return fetch(`${baseUrl}${target}`, { redirect: 'manual', ...options });
}

function loginAttempt() {
  return request('/api/v3/user/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'user1', password: 'password' }),
  });
}

test('credential endpoints rate limit per IP with Retry-After', async () => {
  // Three attempts fit inside the window...
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await loginAttempt();
    assert.equal(response.status, 200, `attempt ${attempt + 1} should be allowed`);
  }

  // ...the next one is throttled.
  const blocked = await loginAttempt();
  assert.equal(blocked.status, 429);
  const retryAfter = Number(blocked.headers.get('retry-after'));
  assert.ok(retryAfter >= 1 && retryAfter <= 60, `retry-after should be sane, got ${retryAfter}`);
  assert.match((await blocked.json()).message, /Too many authentication attempts/);
  // Hardening headers still ride on the throttled response.
  assert.equal(blocked.headers.get('x-content-type-options'), 'nosniff');

  // Non-auth endpoints are unaffected by the budget.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await request('/openapi.json')).status, 200);
  }

  // OAuth credential submissions share the same per-IP budget.
  const oauth = await request('/api/v3/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'token',
      redirect_uri: `${baseUrl}/docs/oauth2-redirect.html`,
      username: 'user1',
      password: 'password',
    }),
  });
  assert.equal(oauth.status, 429);

  // Rendering the login form (GET) is free and stays available.
  const form = await request(
    `/api/v3/oauth/authorize?response_type=token&redirect_uri=${encodeURIComponent(`${baseUrl}/docs/oauth2-redirect.html`)}`,
  );
  assert.equal(form.status, 200);
});