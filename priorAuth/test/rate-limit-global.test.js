// Global per-IP rate limiting: 429 + Retry-After, OperationOutcome on FHIR
// paths. Booted with a tiny PA_RATE_GLOBAL_PER_MIN so the limit is observable.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, request } from './helpers.js';

let env;

before(async () => {
  env = await bootApp({
    env: {
      PA_RATE_GLOBAL_PER_MIN: '4',
    },
  });
});

after(async () => {
  await env.cleanup();
});

test('the global limit throttles with Retry-After (JSON surface)', async () => {
  for (let i = 0; i < 4; i += 1) {
    const res = await request(env.baseUrl, '/healthz');
    assert.equal(res.status, 200, `request ${i + 1}`);
  }
  const throttled = await request(env.baseUrl, '/healthz');
  assert.equal(throttled.status, 429);
  assert.deepEqual(throttled.json, { message: 'Too many requests' });
  const retryAfter = Number(throttled.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
});

test('the global limit answers FHIR paths with OperationOutcome', async () => {
  const throttled = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(throttled.status, 429);
  assert.equal(throttled.json.resourceType, 'OperationOutcome');
  assert.equal(throttled.json.issue[0].code, 'processing');
});