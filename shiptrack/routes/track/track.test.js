// Domain tests for the /t HTML surface: form render, result render, the
// not-found redirect flow, and escaping of event content.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { bootApp, makeParcel, request, TEST_API_KEY } from '../../helpers.js';

let ctx;

before(async () => {
  ctx = await bootApp();
});

after(async () => {
  await ctx.cleanup();
});

test('GET /t renders the tracking form (public)', async () => {
  const response = await request(ctx.baseUrl, '/t');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  assert.match(response.text, /<form action="\/t" method="get">/);
  assert.match(response.text, /name="trackingNumber"/);
  assert.match(response.text, /Track a parcel/i);
  // A clean form carries no error banner.
  assert.ok(!response.text.includes('class="error"'));
});

test('GET /t/:trackingNumber renders status + timeline (public)', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  const scan = await request(ctx.baseUrl, '/events', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { trackingNumber: parcel.trackingNumber, code: 'in_transit', location: 'Springfield' },
  });
  assert.equal(scan.status, 201);

  // No API key: the HTML surface is public like the JSON lookup.
  const response = await request(ctx.baseUrl, `/t/${parcel.trackingNumber}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  assert.ok(response.text.includes(parcel.trackingNumber));
  assert.match(response.text, /Current status:/);
  assert.match(response.text, /in_transit/);
  assert.match(response.text, /label_created/);
  assert.match(response.text, /Springfield/);
});

test('unknown tracking numbers redirect back to the form with an error', async () => {
  const direct = await request(ctx.baseUrl, '/t/ST-0000000000', { redirect: 'manual' });
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.get('location'), '/t?error=not_found');

  const back = await request(ctx.baseUrl, '/t?error=not_found');
  assert.equal(back.status, 200);
  assert.match(back.text, /could not find a parcel/i);
  assert.match(back.text, /role="alert"/);
});

test('GET /t?trackingNumber= hands off to the result route', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);

  // Known number: the form route redirects to the result route.
  const known = await request(ctx.baseUrl, `/t?trackingNumber=${parcel.trackingNumber}`, { redirect: 'manual' });
  assert.equal(known.status, 302);
  assert.equal(known.headers.get('location'), `/t/${parcel.trackingNumber}`);

  const followed = await request(ctx.baseUrl, `/t?trackingNumber=${parcel.trackingNumber}`);
  assert.equal(followed.status, 200);
  assert.ok(followed.text.includes(parcel.trackingNumber));

  // Unknown number: form -> result -> back to the form with the error.
  const hop = await request(ctx.baseUrl, '/t?trackingNumber=ST-0000000000', { redirect: 'manual' });
  assert.equal(hop.status, 302);
  assert.equal(hop.headers.get('location'), '/t/ST-0000000000');
  const settled = await request(ctx.baseUrl, '/t?trackingNumber=ST-0000000000');
  assert.equal(settled.status, 200);
  assert.match(settled.text, /could not find a parcel/i);
});

test('result page escapes event content (no HTML injection)', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  const scan = await request(ctx.baseUrl, '/events', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: {
      trackingNumber: parcel.trackingNumber,
      code: 'in_transit',
      location: '<img src=x onerror=alert(1)>',
      note: '<script>alert(2)</script>',
    },
  });
  assert.equal(scan.status, 201);

  const response = await request(ctx.baseUrl, `/t/${parcel.trackingNumber}`);
  assert.equal(response.status, 200);
  assert.ok(!response.text.includes('<img src=x'));
  assert.ok(!response.text.includes('<script>'));
  assert.match(response.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(response.text, /&lt;script&gt;/);
});

test('repeated query parameters use the first value', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  const handed = await request(
    ctx.baseUrl,
    `/t?trackingNumber=${parcel.trackingNumber}&trackingNumber=other`,
    { redirect: 'manual' },
  );
  assert.equal(handed.status, 302);
  assert.equal(handed.headers.get('location'), `/t/${parcel.trackingNumber}`);

  const errored = await request(ctx.baseUrl, '/t?error=not_found&error=other');
  assert.equal(errored.status, 200);
  assert.match(errored.text, /could not find a parcel/i);
});

test('a corrupt event record surfaces as a 500 error body', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  const lookup = await request(ctx.baseUrl, `/parcels/${parcel.trackingNumber}`);
  const [event] = lookup.json.timeline;
  const eventFile = path.join(ctx.store.dataDir, 'events', `${event.id}.json`);
  await writeFile(eventFile, 'not json');
  try {
    const response = await request(ctx.baseUrl, `/t/${parcel.trackingNumber}`);
    assert.equal(response.status, 500);
    assert.deepEqual(response.json, { error: { code: 'internal', message: 'Internal Server Error' } });
  } finally {
    await writeFile(eventFile, JSON.stringify(event));
  }
});