// Domain tests for the carrier-scan state machine: every legal transition,
// every illegal one (409 + structured error body), terminal-state rejection,
// and the event record shape.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, makeParcel, request, TEST_API_KEY } from '../../helpers.js';
import { EVENT_CODES, TERMINAL_STATUSES, TRANSITIONS } from './events.service.js';

// Hardcoded here on purpose (independent of the service implementation):
// the legal edge of the state machine.
const ALL_CODES = ['label_created', 'in_transit', 'out_for_delivery', 'failed_attempt', 'delivered', 'returned'];
const LEGAL = {
  label_created: ['in_transit'],
  in_transit: ['out_for_delivery', 'failed_attempt'],
  out_for_delivery: ['delivered', 'failed_attempt'],
  failed_attempt: ['out_for_delivery', 'returned'],
  delivered: [],
  returned: [],
};

// Legal API paths that drive a fresh parcel to each status.
const PATHS = {
  label_created: [],
  in_transit: ['in_transit'],
  out_for_delivery: ['in_transit', 'out_for_delivery'],
  failed_attempt: ['in_transit', 'failed_attempt'],
  delivered: ['in_transit', 'out_for_delivery', 'delivered'],
  returned: ['in_transit', 'failed_attempt', 'returned'],
};

let ctx;

before(async () => {
  ctx = await bootApp();
});

after(async () => {
  await ctx.cleanup();
});

async function appendScan(trackingNumber, code, extra = {}) {
  return request(ctx.baseUrl, '/events', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { trackingNumber, code, ...extra },
  });
}

test('the state machine table matches the spec', () => {
  assert.deepEqual(TRANSITIONS, {
    label_created: { in_transit: 'in_transit' },
    in_transit: { out_for_delivery: 'out_for_delivery', failed_attempt: 'failed_attempt' },
    out_for_delivery: { delivered: 'delivered', failed_attempt: 'failed_attempt' },
    failed_attempt: { out_for_delivery: 'out_for_delivery', returned: 'returned' },
    delivered: {},
    returned: {},
  });
  assert.deepEqual(EVENT_CODES, ALL_CODES);
  assert.deepEqual(TERMINAL_STATUSES, ['delivered', 'returned']);
});

test('POST /events requires the API key', async () => {
  const response = await request(ctx.baseUrl, '/events', {
    method: 'POST',
    body: { trackingNumber: 'ST-0000000000', code: 'in_transit' },
  });
  assert.equal(response.status, 401);
  assert.equal(response.json.error.code, 'unauthorized');
});

test('legal lifecycle: label_created -> in_transit -> out_for_delivery -> delivered', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  let current = parcel;
  let first = true;
  for (const code of ['in_transit', 'out_for_delivery', 'delivered']) {
    const response = await appendScan(parcel.trackingNumber, code, first ? { location: 'Springfield', note: 'Departure scan' } : {});
    first = false;
    assert.equal(response.status, 201);
    current = response.json.parcel;
    assert.equal(current.status, code);
    assert.ok(current.updatedAt >= current.createdAt);
    const event = response.json.event;
    assert.equal(event.code, code);
    assert.equal(event.parcelId, parcel.id);
    assert.ok(event.timestamp);
  }
  assert.equal(current.status, 'delivered');

  // The public lookup shows the full timeline with location/note preserved.
  const lookup = await request(ctx.baseUrl, `/parcels/${parcel.trackingNumber}`);
  assert.equal(lookup.status, 200);
  assert.deepEqual(
    lookup.json.timeline.map((event) => event.code),
    ['label_created', 'in_transit', 'out_for_delivery', 'delivered'],
  );
  const transit = lookup.json.timeline.find((event) => event.code === 'in_transit');
  assert.equal(transit.location, 'Springfield');
  assert.equal(transit.note, 'Departure scan');
  assert.equal(lookup.json.timeline.find((event) => event.code === 'label_created').location, undefined);
});

test('failed attempt from in_transit, then retry via out_for_delivery to delivered', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);

  await appendScan(parcel.trackingNumber, 'in_transit');
  const failed = await appendScan(parcel.trackingNumber, 'failed_attempt', { note: 'No one home' });
  assert.equal(failed.status, 201);
  assert.equal(failed.json.parcel.status, 'failed_attempt');

  const retry = await appendScan(parcel.trackingNumber, 'out_for_delivery');
  assert.equal(retry.status, 201);
  assert.equal(retry.json.parcel.status, 'out_for_delivery');

  const delivered = await appendScan(parcel.trackingNumber, 'delivered');
  assert.equal(delivered.status, 201);
  assert.equal(delivered.json.parcel.status, 'delivered');
});

test('failed attempt from out_for_delivery, then returned (terminal)', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  await appendScan(parcel.trackingNumber, 'in_transit');
  await appendScan(parcel.trackingNumber, 'out_for_delivery');

  const failed = await appendScan(parcel.trackingNumber, 'failed_attempt');
  assert.equal(failed.status, 201);
  assert.equal(failed.json.parcel.status, 'failed_attempt');

  const returned = await appendScan(parcel.trackingNumber, 'returned');
  assert.equal(returned.status, 201);
  assert.equal(returned.json.parcel.status, 'returned');
});

test('every illegal transition is rejected with 409 invalid_transition', async () => {
  for (const status of ALL_CODES) {
    const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
    for (const code of PATHS[status]) {
      const drive = await appendScan(parcel.trackingNumber, code);
      assert.equal(drive.status, 201, `drive path failed for ${status}`);
    }
    for (const code of ALL_CODES) {
      if (LEGAL[status].includes(code)) {
        continue;
      }
      const response = await appendScan(parcel.trackingNumber, code);
      assert.equal(response.status, 409, `${status} + ${code} should be illegal`);
      assert.equal(response.json.error.code, 'invalid_transition');
      assert.ok(response.json.error.message.includes(status));
      if (TERMINAL_STATUSES.includes(status)) {
        assert.ok(response.json.error.message.includes('terminal'));
      }
    }
    // Rejected scans left the parcel untouched.
    const lookup = await request(ctx.baseUrl, `/parcels/${parcel.trackingNumber}`);
    assert.equal(lookup.json.parcel.status, status);
    assert.equal(lookup.json.timeline.length, 1 + PATHS[status].length);
  }
});

test('unknown parcels are a 404 parcel_not_found', async () => {
  const response = await appendScan('ST-1111111111', 'in_transit');
  assert.equal(response.status, 404);
  assert.equal(response.json.error.code, 'parcel_not_found');
  assert.ok(response.json.error.message);
});

test('invalid payloads are a 400 invalid_request', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  const cases = [
    { code: 'in_transit' }, // missing trackingNumber
    { trackingNumber: parcel.trackingNumber }, // missing code
    { trackingNumber: parcel.trackingNumber, code: 'teleported' }, // unknown code
    { trackingNumber: 'x'.repeat(65), code: 'in_transit' }, // trackingNumber too long
    { trackingNumber: parcel.trackingNumber, code: 'in_transit', location: 'x'.repeat(201) }, // location too long
    { trackingNumber: parcel.trackingNumber, code: 'in_transit', note: 'x'.repeat(501) }, // note too long
    ['array'],
    { trackingNumber: parcel.trackingNumber, code: 'in_transit', extra: 1 }, // unknown field
    { trackingNumber: parcel.trackingNumber, code: 'in_transit', location: 5 }, // wrong type
  ];
  for (const body of cases) {
    const response = await request(ctx.baseUrl, '/events', {
      apiKey: TEST_API_KEY,
      method: 'POST',
      body,
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, 'invalid_request');
    assert.ok(response.json.error.message);
  }
});

test('blank location/note are recorded as absent', async () => {
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  const response = await appendScan(parcel.trackingNumber, 'in_transit', { location: '  ', note: ' ' });
  assert.equal(response.status, 201);
  assert.ok(!('location' in response.json.event));
  assert.ok(!('note' in response.json.event));
});