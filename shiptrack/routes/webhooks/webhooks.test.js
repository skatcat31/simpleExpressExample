// Domain tests for webhook subscriptions and the delivery queue: filters,
// retry/backoff, per-attempt logging, cancellation, timeouts, and the
// guarantee that delivery failures never affect API responses.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { bootApp, makeParcel, request, startReceiver, TEST_API_KEY, waitFor } from '../../helpers.js';
import { scheduleStatusChange, whenQueueIdle } from './webhooks.service.js';

let ctx;
let receiver;

before(async () => {
  ctx = await bootApp();
  receiver = await startReceiver();
});

after(async () => {
  await receiver.close();
  await ctx.cleanup();
});

async function subscribe(body = {}, url = `${receiver.baseUrl}/hook`) {
  const response = await request(ctx.baseUrl, '/webhooks/subscriptions', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { url, ...body },
  });
  assert.equal(response.status, 201);
  return response.json.subscription;
}

async function deliveryLogFor(subscriptionId) {
  const response = await request(ctx.baseUrl, '/webhooks/deliveries', { apiKey: TEST_API_KEY });
  assert.equal(response.status, 200);
  return response.json.deliveries.filter((entry) => entry.subscriptionId === subscriptionId);
}

async function appendScan(trackingNumber, code) {
  return request(ctx.baseUrl, '/events', {
    apiKey: TEST_API_KEY,
    method: 'POST',
    body: { trackingNumber, code },
  });
}

test('subscription management requires the API key', async () => {
  const created = await request(ctx.baseUrl, '/webhooks/subscriptions', {
    method: 'POST',
    body: { url: 'http://example.com/hook' },
  });
  assert.equal(created.status, 401);

  const listed = await request(ctx.baseUrl, '/webhooks/subscriptions');
  assert.equal(listed.status, 401);

  const cancelled = await request(ctx.baseUrl, '/webhooks/subscriptions/whatever', { method: 'DELETE' });
  assert.equal(cancelled.status, 401);

  const deliveries = await request(ctx.baseUrl, '/webhooks/deliveries');
  assert.equal(deliveries.status, 401);
});

test('subscription creation validates url and filters', async () => {
  const cases = [
    {}, // missing url
    { url: 'not a url' },
    { url: 'ftp://example.com/hook' },
    { url: `http://example.com/${'x'.repeat(2048)}` }, // url too long
    { url: `${receiver.baseUrl}/hook`, events: Array.from({ length: 17 }, () => 'delivered') }, // filter too long
    { url: `${receiver.baseUrl}/hook`, events: ['teleported'] }, // unknown code
    { url: `${receiver.baseUrl}/hook`, events: [123] }, // non-string entry
    { url: `${receiver.baseUrl}/hook`, events: [] }, // empty filter
    { url: `${receiver.baseUrl}/hook`, statuses: 'delivered' }, // not an array
    { url: `${receiver.baseUrl}/hook`, typo: true }, // unknown field
  ];
  for (const body of cases) {
    const response = await request(ctx.baseUrl, '/webhooks/subscriptions', {
      apiKey: TEST_API_KEY,
      method: 'POST',
      body,
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, 'invalid_request');
    assert.ok(response.json.error.message);
  }
});

test('subscriptions can be created, listed, and cancelled', async () => {
  const subscription = await subscribe();
  assert.equal(subscription.active, true);
  assert.ok(subscription.id);
  assert.ok(subscription.createdAt);
  assert.equal(subscription.url, `${receiver.baseUrl}/hook`);

  const listed = await request(ctx.baseUrl, '/webhooks/subscriptions', { apiKey: TEST_API_KEY });
  assert.equal(listed.status, 200);
  assert.ok(listed.json.subscriptions.some((entry) => entry.id === subscription.id));

  const cancelled = await request(ctx.baseUrl, `/webhooks/subscriptions/${subscription.id}`, {
    apiKey: TEST_API_KEY,
    method: 'DELETE',
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.subscription.active, false);

  // Cancelling again is idempotent.
  const again = await request(ctx.baseUrl, `/webhooks/subscriptions/${subscription.id}`, {
    apiKey: TEST_API_KEY,
    method: 'DELETE',
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.subscription.active, false);

  const missing = await request(ctx.baseUrl, '/webhooks/subscriptions/nope', {
    apiKey: TEST_API_KEY,
    method: 'DELETE',
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'subscription_not_found');
});

test('status changes fan out to matching subscriptions', async () => {
  const before = receiver.received.length;
  const subscription = await subscribe();

  // Parcel creation is itself a status change (label_created).
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  await waitFor(() => receiver.received.length >= before + 1);
  const creationDelivery = receiver.received[before].body;
  assert.equal(creationDelivery.event, 'label_created');
  assert.equal(creationDelivery.status, 'label_created');
  assert.equal(creationDelivery.subscriptionId, subscription.id);

  const scan = await appendScan(parcel.trackingNumber, 'in_transit');
  assert.equal(scan.status, 201);
  await waitFor(() => receiver.received.length >= before + 2);
  const delivery = receiver.received[before + 1].body;
  assert.equal(delivery.event, 'in_transit');
  assert.equal(delivery.status, 'in_transit');
  assert.equal(delivery.subscriptionId, subscription.id);
  assert.deepEqual(delivery.parcel, { id: parcel.id, trackingNumber: parcel.trackingNumber });
  assert.ok(delivery.timestamp);

  // Every attempt was logged as delivered on the first try.
  const log = await waitFor(() =>
    deliveryLogFor(subscription.id).then((entries) => (entries.length >= 2 ? entries : null)),
  );
  assert.equal(log.length, 2);
  assert.ok(log.every((entry) => entry.outcome === 'delivered' && entry.attempt === 1));
  assert.ok(log.every((entry) => entry.url === `${receiver.baseUrl}/hook`));
  assert.ok(log.every((entry) => entry.trackingNumber === parcel.trackingNumber));
});

test('event filter is honored', async () => {
  const before = receiver.received.length;
  // Sentinel with no filter proves the queue processed every event; the
  // filtered subscription must only ever see 'delivered'.
  const sentinel = await subscribe();
  const subscription = await subscribe({ events: ['delivered'] });

  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY); // label_created: filtered out
  await appendScan(parcel.trackingNumber, 'in_transit'); // filtered out
  await appendScan(parcel.trackingNumber, 'out_for_delivery'); // filtered out
  await appendScan(parcel.trackingNumber, 'delivered'); // matches

  // Jobs run concurrently, so wait for the sentinel's own deliveries
  // (a received entry could belong to the filtered subscription).
  await waitFor(() =>
    Promise.resolve(
      receiver.received.slice(before).filter((entry) => entry.body?.subscriptionId === sentinel.id).length >= 4,
    ),
  );
  const sentinelCount = receiver.received.slice(before).filter((entry) => entry.body?.subscriptionId === sentinel.id).length;
  assert.equal(sentinelCount, 4);

  const log = await waitFor(() =>
    deliveryLogFor(subscription.id).then((entries) => (entries.length >= 1 ? entries : null)),
  );
  assert.equal(log.length, 1);
  assert.equal(log[0].event, 'delivered');
  assert.equal(log[0].status, 'delivered');
  assert.equal(log[0].outcome, 'delivered');
});

test('status filter is honored', async () => {
  const subscription = await subscribe({ statuses: ['failed_attempt'] });
  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);

  await appendScan(parcel.trackingNumber, 'in_transit'); // no match
  await appendScan(parcel.trackingNumber, 'failed_attempt'); // match
  await appendScan(parcel.trackingNumber, 'out_for_delivery'); // no match (retry)

  const log = await waitFor(() =>
    deliveryLogFor(subscription.id).then((entries) => (entries.length >= 1 ? entries : null)),
  );
  assert.equal(log.length, 1);
  assert.equal(log[0].event, 'failed_attempt');
});

test('delivery retries with backoff and eventually succeeds', async () => {
  // Fails the first two attempts, accepts the third.
  const flaky = await startReceiver({ behavior: (count) => ({ status: count <= 2 ? 500 : 200 }) });
  try {
    const subscription = await subscribe({}, `${flaky.baseUrl}/hook`);
    // The API call itself must not wait for (or fail on) the retries.
    const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
    assert.equal(parcel.status, 'label_created');

    await waitFor(() => flaky.received.length >= 3);
    const log = await waitFor(() =>
      deliveryLogFor(subscription.id).then((entries) => (entries.length >= 3 ? entries : null)),
    );
    const byAttempt = Object.fromEntries(log.map((entry) => [entry.attempt, entry]));
    assert.equal(byAttempt[1].outcome, 'failed');
    assert.match(byAttempt[1].error, /HTTP 500/);
    assert.equal(byAttempt[2].outcome, 'failed');
    assert.equal(byAttempt[3].outcome, 'delivered');
  } finally {
    await flaky.close();
  }
});

test('retries are capped and failures never break the API request', async () => {
  const failing = await startReceiver({ behavior: () => ({ status: 503 }) });
  try {
    const subscription = await subscribe({}, `${failing.baseUrl}/hook`);

    // Creation and a scan both succeed instantly despite the dead endpoint.
    const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
    const scan = await appendScan(parcel.trackingNumber, 'in_transit');
    assert.equal(scan.status, 201);

    // Two events x three capped attempts each, all logged as failed.
    const log = await waitFor(() =>
      deliveryLogFor(subscription.id).then((entries) => (entries.length >= 6 ? entries : null)),
    );
    assert.equal(log.length, 6);
    assert.ok(log.every((entry) => entry.outcome === 'failed'));
    assert.ok(log.every((entry) => typeof entry.error === 'string' && entry.error !== ''));
    assert.deepEqual(
      [...new Set(log.map((entry) => entry.attempt))].sort(),
      [1, 2, 3],
    );

    // Give any (nonexistent) further attempts a chance to appear, then
    // confirm the cap held.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await deliveryLogFor(subscription.id)).length, 6);
  } finally {
    await failing.close();
  }
});

test('timed-out deliveries are logged with the timeout as last error', async () => {
  const hanging = await startReceiver({ behavior: () => ({ hang: true }) });
  try {
    process.env.SHIPTRACK_WEBHOOK_TIMEOUT_MS = '50';
    const subscription = await subscribe({}, `${hanging.baseUrl}/hook`);
    await makeParcel(ctx.baseUrl, TEST_API_KEY);
    // The delivery job is still in flight here — the idle waiter must
    // register and resolve once the queue drains.
    const idle = whenQueueIdle();

    const log = await waitFor(() =>
      deliveryLogFor(subscription.id).then((entries) => (entries.length >= 3 ? entries : null)),
    );
    assert.ok(log.every((entry) => entry.outcome === 'failed'));
    assert.match(log[0].error, /timed out after 50ms/);
    await idle;
  } finally {
    delete process.env.SHIPTRACK_WEBHOOK_TIMEOUT_MS;
    await hanging.close();
  }
});

test('a broken queue step is logged, never fatal', async () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const brokenPlugins = {
      store: {
        list: async () => {
          throw new Error('store unavailable');
        },
      },
    };
    scheduleStatusChange(brokenPlugins, {
      parcelId: 'parcel-1',
      trackingNumber: 'ST-0000000000',
      event: 'in_transit',
      status: 'in_transit',
      timestamp: new Date().toISOString(),
    });
    await whenQueueIdle();
    assert.ok(
      logged.some((line) => line.includes('[webhook] delivery job failed') && line.includes('store unavailable')),
    );
  } finally {
    console.error = originalError;
  }
});

test('cancelled subscriptions receive nothing', async () => {
  const sentinel = await subscribe();
  const doomed = await subscribe();
  const cancelled = await request(ctx.baseUrl, `/webhooks/subscriptions/${doomed.id}`, {
    apiKey: TEST_API_KEY,
    method: 'DELETE',
  });
  assert.equal(cancelled.status, 200);

  const parcel = await makeParcel(ctx.baseUrl, TEST_API_KEY);
  await appendScan(parcel.trackingNumber, 'in_transit');

  // The sentinel's completed deliveries prove the queue processed both
  // events; the cancelled subscription must have none.
  const sentinelLog = await waitFor(() =>
    deliveryLogFor(sentinel.id).then((entries) => (entries.length >= 2 ? entries : null)),
  );
  assert.equal(sentinelLog.length, 2);
  assert.equal((await deliveryLogFor(doomed.id)).length, 0);
  assert.ok(!receiver.received.some((entry) => entry.body?.subscriptionId === doomed.id));
});

// Runs last: corrupts live records, so nothing may read them afterwards.
test('corrupt records surface as 500 error bodies on the list endpoints', async () => {
  await writeFile(path.join(ctx.store.dataDir, 'subscriptions', 'corrupt.json'), 'not json');
  const subscriptions = await request(ctx.baseUrl, '/webhooks/subscriptions', { apiKey: TEST_API_KEY });
  assert.equal(subscriptions.status, 500);
  assert.deepEqual(subscriptions.json, { error: { code: 'internal', message: 'Internal Server Error' } });

  await writeFile(path.join(ctx.store.dataDir, 'deliveries', 'corrupt.json'), 'not json');
  const deliveries = await request(ctx.baseUrl, '/webhooks/deliveries', { apiKey: TEST_API_KEY });
  assert.equal(deliveries.status, 500);
  assert.equal(deliveries.json.error.code, 'internal');
});