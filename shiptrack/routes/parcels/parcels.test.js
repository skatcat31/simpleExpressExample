// Domain tests for parcel creation (authenticated) and the public lookup.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, makeParcel, request, TEST_API_KEY } from '../../helpers.js';
import { createParcel, lookupParcel } from './parcels.service.js';

let ctx;

before(async () => {
  ctx = await bootApp();
});

after(async () => {
  await ctx.cleanup();
});

test('POST /parcels rejects missing or invalid API keys with 401 JSON', async () => {
  const noKey = await request(ctx.baseUrl, '/parcels', { method: 'POST', body: {} });
  assert.equal(noKey.status, 401);
  assert.equal(noKey.json.error.code, 'unauthorized');
  assert.ok(typeof noKey.json.error.message === 'string' && noKey.json.error.message !== '');

  const wrongKey = await request(ctx.baseUrl, '/parcels', {
    apiKey: 'definitely-wrong',
    method: 'POST',
    body: {},
  });
  assert.equal(wrongKey.status, 401);
  assert.equal(wrongKey.json.error.code, 'unauthorized');

  // Same body for a malformed authorization header — no leakage of why.
  const malformed = await request(ctx.baseUrl, '/parcels', {
    method: 'POST',
    body: {},
    headers: { authorization: 'Basic whatever' },
  });
  assert.equal(malformed.status, 401);
  assert.equal(malformed.json.error.code, 'unauthorized');
});

test('POST /parcels creates a parcel with a generated tracking number', async () => {
  const response = await request(ctx.baseUrl, '/parcels', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { recipient: 'Ada Lovelace', note: 'Fragile' },
  });
  assert.equal(response.status, 201);
  const { parcel } = response.json;
  assert.match(parcel.trackingNumber, /^ST-[0-9A-F]{10}$/);
  assert.ok(parcel.id);
  assert.equal(parcel.status, 'label_created');
  assert.equal(parcel.recipient, 'Ada Lovelace');
  assert.equal(parcel.note, 'Fragile');
  assert.equal(parcel.createdAt, parcel.updatedAt);
});

test('POST /parcels accepts an empty or absent body', async () => {
  const empty = await request(ctx.baseUrl, '/parcels', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: {},
  });
  assert.equal(empty.status, 201);
  assert.equal(empty.json.parcel.status, 'label_created');
  assert.ok(!('recipient' in empty.json.parcel));

  const absent = await request(ctx.baseUrl, '/parcels', { apiKey: TEST_API_KEY, method: 'POST' });
  assert.equal(absent.status, 201);
  assert.match(absent.json.parcel.trackingNumber, /^ST-/);
});

test('POST /parcels rejects invalid payloads with 400 + error body', async () => {
  const cases = [
    ['array'],
    { recipient: 42 },
    { recipient: 'x'.repeat(121) },
    { note: 'x'.repeat(501) },
    { unknown: true },
  ];
  for (const body of cases) {
    const response = await request(ctx.baseUrl, '/parcels', {
      apiKey: TEST_API_KEY,
      method: 'POST',
      body,
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, 'invalid_request');
    assert.ok(response.json.error.message);
  }
});

test('blank optional fields are stored as absent', async () => {
  const response = await request(ctx.baseUrl, '/parcels', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { recipient: '   ', note: ' ' },
  });
  assert.equal(response.status, 201);
  assert.ok(!('recipient' in response.json.parcel));
  assert.ok(!('note' in response.json.parcel));
});

test('oversized bodies are a 413 payload_too_large', async () => {
  const response = await request(ctx.baseUrl, '/parcels', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { note: 'x'.repeat(70 * 1024) },
  });
  assert.equal(response.status, 413);
  assert.equal(response.json.error.code, 'payload_too_large');
});

test('tracking number allocation retries on collision and fails closed', async () => {
  // Every allocation attempt collides: the service gives up with a 500
  // rather than reusing a tracking number.
  const fakePlugins = { store: { get: async () => ({ id: 'occupied' }) } };
  await assert.rejects(
    () => createParcel(fakePlugins, { recipient: null, note: null }),
    (error) => error.status === 500 && error.code === 'internal',
  );
});

test('lookupParcel never throws on odd input', async () => {
  const plugins = ctx.app.locals.plugins;
  assert.equal(await lookupParcel(plugins, 42), null);
  assert.equal(await lookupParcel(plugins, '../etc/passwd'), null);
});

test('malformed JSON body is a 400 invalid_json', async () => {
  const response = await fetch(`${ctx.baseUrl}/parcels`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TEST_API_KEY}`, 'content-type': 'application/json' },
    body: '{"recipient": ',
  });
  assert.equal(response.status, 400);
  const json = await response.json();
  assert.equal(json.error.code, 'invalid_json');
  assert.ok(json.error.message);
});

test('GET /parcels/:trackingNumber is public and returns status + timeline', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  // No API key: the lookup surface is public.
  const response = await request(ctx.baseUrl, `/parcels/${parcel.trackingNumber}`);
  assert.equal(response.status, 200);
  assert.equal(response.json.parcel.trackingNumber, parcel.trackingNumber);
  assert.equal(response.json.parcel.status, 'label_created');
  assert.equal(response.json.timeline.length, 1);
  const [event] = response.json.timeline;
  assert.equal(event.code, 'label_created');
  assert.equal(event.parcelId, parcel.id);
  assert.ok(event.timestamp);
});

test('GET /parcels/:trackingNumber 404s for unknown or malformed numbers', async () => {
  const unknown = await request(ctx.baseUrl, '/parcels/ST-0000000000');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, 'parcel_not_found');
  assert.ok(unknown.json.error.message);

  // Anything that is not a well-formed tracking number never reaches the
  // store and answers the same clean 404.
  const malformed = await request(ctx.baseUrl, '/parcels/not-a-tracking-number');
  assert.equal(malformed.status, 404);
  assert.equal(malformed.json.error.code, 'parcel_not_found');
});