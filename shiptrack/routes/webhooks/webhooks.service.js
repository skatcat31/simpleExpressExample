// In-process webhook delivery queue.
//
// On each parcel status change the API schedules fan-out synchronously —
// scheduling does no I/O, so delivery can never fail the request. The queue
// then delivers in the background with bounded concurrency: each matching
// subscription gets up to MAX_ATTEMPTS attempts with exponential backoff
// (capped at MAX_BACKOFF_MS), and every attempt is logged to the store
// (subscription, url, status, attempt number, outcome, last error).
//
// Filters: a subscription may carry optional `events` / `statuses` arrays;
// a notification matches when the change's event code is in `events` and its
// status is in `statuses` (an absent filter matches everything).
//
// Timing knobs for tests/tuning (read per delivery, env-injectable):
//   SHIPTRACK_WEBHOOK_BACKOFF_MS — base backoff (default 250ms; delays are
//                                  base * 2^(attempt-1), capped)
//   SHIPTRACK_WEBHOOK_TIMEOUT_MS — per-attempt fetch timeout (default 5s)

import { randomUUID } from 'node:crypto';

export const MAX_ATTEMPTS = 3;

const DEFAULT_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_JOBS = 4;

const pending = [];
const idleWaiters = [];
let inFlight = 0;

function envNumber(name, fallback) {
  const configured = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(configured) && configured >= 0 ? configured : fallback;
}

function backoffMs() {
  return envNumber('SHIPTRACK_WEBHOOK_BACKOFF_MS', DEFAULT_BACKOFF_MS);
}

function timeoutMs() {
  return envNumber('SHIPTRACK_WEBHOOK_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Match a status change against a subscription's optional filters.
function matchesFilters(subscription, change) {
  if (Array.isArray(subscription.events) && !subscription.events.includes(change.event)) {
    return false;
  }
  if (Array.isArray(subscription.statuses) && !subscription.statuses.includes(change.status)) {
    return false;
  }
  return true;
}

function describeError(error) {
  if (error?.name === 'TimeoutError') {
    return `Request timed out after ${timeoutMs()}ms`;
  }
  return error?.message || 'Delivery failed';
}

async function logAttempt(plugins, entry) {
  const record = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    ...entry,
  };
  await plugins.store.put('deliveries', record.id, record);
}

// Deliver one notification to one subscription, retrying with capped
// exponential backoff. Every attempt is logged. Returns true when the
// endpoint eventually accepted the payload.
async function deliverWithRetries(plugins, subscription, change) {
  const payload = {
    subscriptionId: subscription.id,
    event: change.event,
    status: change.status,
    parcel: { id: change.parcelId, trackingNumber: change.trackingNumber },
    timestamp: change.timestamp,
  };
  const body = JSON.stringify(payload);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let outcome = 'delivered';
    let error = null;
    try {
      const response = await fetch(subscription.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs()),
      });
      if (!response.ok) {
        throw new Error(`Endpoint responded with HTTP ${response.status}`);
      }
    } catch (err) {
      outcome = 'failed';
      error = describeError(err);
    }
    await logAttempt(plugins, {
      subscriptionId: subscription.id,
      url: subscription.url,
      parcelId: change.parcelId,
      trackingNumber: change.trackingNumber,
      event: change.event,
      status: change.status,
      attempt,
      outcome,
      ...(error !== null ? { error } : {}),
    });
    if (outcome === 'delivered') {
      return true;
    }
    if (attempt < MAX_ATTEMPTS) {
      const delay = Math.min(backoffMs() * 2 ** (attempt - 1), MAX_BACKOFF_MS);
      await sleep(delay);
    }
  }
  return false;
}

async function runJob(job) {
  try {
    const subscriptions = await job.plugins.store.list('subscriptions');
    const targets = subscriptions.filter(
      (subscription) => subscription.active === true && matchesFilters(subscription, job.change),
    );
    for (const subscription of targets) {
      await deliverWithRetries(job.plugins, subscription, job.change);
    }
  } catch (error) {
    // A broken queue step must never become an unhandled rejection.
    console.error('[webhook] delivery job failed:', error?.message);
  }
}

function pump() {
  while (inFlight < MAX_CONCURRENT_JOBS && pending.length > 0) {
    const job = pending.shift();
    inFlight += 1;
    // runJob never rejects; the finally always returns the slot to the pool.
    void runJob(job).finally(() => {
      inFlight -= 1;
      pump();
      notifyIdle();
    });
  }
}

function notifyIdle() {
  if (pending.length === 0 && inFlight === 0) {
    for (const resolve of idleWaiters) {
      resolve();
    }
    idleWaiters.length = 0;
  }
}

// Resolves when the queue has fully drained (nothing pending, nothing in
// flight). Delivery jobs write to the store as they complete, so anything
// that shuts down or cleans up should wait for this first (the tests do).
export function whenQueueIdle() {
  if (pending.length === 0 && inFlight === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

// Schedule fan-out for a status change. Synchronous by design: the request
// path enqueues and moves on; matching and delivery happen in the background.
export function scheduleStatusChange(plugins, change) {
  pending.push({ plugins, change });
  pump();
}