// Rate limiting on the token endpoint (credential-stuffing defense).
// Booted with a strict PA_RATE_TOKEN_PER_MIN so the limit is observable.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, request } from './helpers.js';

let env;

before(async () => {
  env = await bootApp({
    env: {
      PA_RATE_TOKEN_PER_MIN: '3',
      PA_RATE_GLOBAL_PER_MIN: '300',
    },
  });
});

after(async () => {
  await env.cleanup();
});

test('the token endpoint rate-limits per minute with Retry-After', async () => {
  const body = { username: 'dr.foster', password: 'wrong-on-purpose' };
  // First PA_RATE_TOKEN_PER_MIN attempts pass through to credential checking.
  for (let i = 0; i < 3; i += 1) {
    const res = await request(env.baseUrl, '/idp/token', { method: 'POST', body });
    assert.equal(res.status, 401, `attempt ${i + 1}`);
    assert.equal(res.json.error, 'invalid_grant');
  }
  // The next one is throttled — before any password hashing happens.
  const throttled = await request(env.baseUrl, '/idp/token', { method: 'POST', body });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.json.error, 'too_many_requests');
  const retryAfter = Number(throttled.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
});

test('the global limit still allows normal traffic after token throttling', async () => {
  // Different bucket: the global limit (300/min) is untouched.
  const res = await request(env.baseUrl, '/healthz');
  assert.equal(res.status, 200);
});