// Unit tests for the shared test helpers (their failure paths; the happy
// paths are exercised by every domain test that uses them).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, makeParcel, request, startReceiver, TEST_API_KEY, waitFor } from './helpers.js';

let ctx;

before(async () => {
  ctx = await bootApp();
});

after(async () => {
  await ctx.cleanup();
});

test('waitFor resolves on truthy and throws on timeout', async () => {
  assert.equal(await waitFor(() => 'ok', { interval: 1 }), 'ok');
  await assert.rejects(() => waitFor(() => false, { timeout: 30, interval: 5 }), /Timed out waiting/);
});

test('makeParcel rejects when creation fails', async () => {
  await assert.rejects(() => makeParcel(ctx.baseUrl, TEST_API_KEY, ['array']), /Parcel creation failed: 400/);
});

test('request returns text for non-JSON responses', async () => {
  const response = await request(ctx.baseUrl, '/t');
  assert.equal(response.json, null);
  assert.match(response.text, /<html/i);
});

test('receiver records non-JSON bodies; null behaviors fall back to 200', async () => {
  const receiver = await startReceiver({ behavior: () => null });
  try {
    const response = await fetch(receiver.baseUrl, { method: 'POST', body: 'not json' });
    assert.equal(response.status, 200);
    assert.equal(receiver.received.length, 1);
    assert.equal(receiver.received[0].body, null);
  } finally {
    await receiver.close();
  }
});