// The parcel status state machine and carrier-scan appending. Colocated
// business logic — simpleexpress never scans it.
//
//   label_created -> in_transit -> out_for_delivery -> delivered
//
// failed_attempt may occur from in_transit or out_for_delivery; after a
// failed attempt the parcel either retries via out_for_delivery or is
// returned. delivered and returned are terminal.
//
// Every event records parcelId, code, timestamp and optional location/note.
// An illegal transition throws HttpError(409, 'invalid_transition'), which
// middleware/90-errors.js renders as { error: { code, message } }.

import { randomUUID } from 'node:crypto';
import { HttpError } from '../../errors.js';

export const EVENT_CODES = [
  'label_created',
  'in_transit',
  'out_for_delivery',
  'failed_attempt',
  'delivered',
  'returned',
];

export const TERMINAL_STATUSES = ['delivered', 'returned'];

// current status -> { event code: resulting status }
export const TRANSITIONS = {
  label_created: { in_transit: 'in_transit' },
  in_transit: { out_for_delivery: 'out_for_delivery', failed_attempt: 'failed_attempt' },
  out_for_delivery: { delivered: 'delivered', failed_attempt: 'failed_attempt' },
  failed_attempt: { out_for_delivery: 'out_for_delivery', returned: 'returned' },
  delivered: {},
  returned: {},
};

export function nextStatus(currentStatus, code) {
  return TRANSITIONS[currentStatus]?.[code];
}

function nowIso() {
  return new Date().toISOString();
}

function buildEvent(parcel, code, { location, note } = {}) {
  const event = {
    id: randomUUID(),
    parcelId: parcel.id,
    code,
    timestamp: nowIso(),
  };
  if (typeof location === 'string' && location !== '') {
    event.location = location;
  }
  if (typeof note === 'string' && note !== '') {
    event.note = note;
  }
  return event;
}

// The initial label_created event recorded when a parcel is created.
export async function recordLabelCreated(plugins, parcel) {
  const event = buildEvent(parcel, 'label_created');
  await plugins.store.put('events', event.id, event);
  return event;
}

// Append a carrier scan: validate the transition, record the event, and move
// the parcel to the derived status. Returns { parcel, event }.
export async function appendEvent(plugins, parcel, code, options = {}) {
  const next = nextStatus(parcel.status, code);
  if (!next) {
    const terminal = TERMINAL_STATUSES.includes(parcel.status) ? ' (terminal status)' : '';
    throw new HttpError(
      409,
      'invalid_transition',
      `Cannot apply event '${code}' to a parcel in status '${parcel.status}'${terminal}`,
    );
  }
  const event = buildEvent(parcel, code, options);
  await plugins.store.put('events', event.id, event);
  const updated = { ...parcel, status: next, updatedAt: event.timestamp };
  await plugins.store.put('parcels', updated.trackingNumber, updated);
  return { parcel: updated, event };
}

// The status-change fact handed to the webhook delivery queue. After a
// successful append the parcel's status equals the event code (the state
// machine has no self-loops), so every legal scan is a status change.
export function toStatusChange(parcel, event) {
  return {
    parcelId: parcel.id,
    trackingNumber: parcel.trackingNumber,
    event: event.code,
    status: parcel.status,
    timestamp: event.timestamp,
  };
}