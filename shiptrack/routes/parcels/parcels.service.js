// Parcel lifecycle service: creation (with generated tracking number) and
// public lookup. Colocated business logic — simpleexpress never scans it;
// route modules in this domain (and the events domain) import it directly.

import { randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from '../../errors.js';

export const TRACKING_PREFIX = 'ST-';

// Generated tracking numbers are ST- followed by 10 uppercase hex chars.
// The pattern doubles as an input guard for lookups: anything else can never
// be a store key, so weird public URLs fail fast with a clean 404/redirect
// instead of reaching the filesystem layer.
export const TRACKING_NUMBER_PATTERN = /^ST-[0-9A-F]{10}$/;

const MAX_NUMBER_ATTEMPTS = 5;

function generateTrackingNumber() {
  return `${TRACKING_PREFIX}${randomBytes(5).toString('hex').toUpperCase()}`;
}

// Create a parcel in its initial label_created state. The tracking number is
// the store key, so uniqueness is checked at allocation time (the collision
// path is effectively unreachable but handled anyway).
export async function createParcel(plugins, payload) {
  const { store } = plugins;
  let trackingNumber = null;
  for (let attempt = 0; attempt < MAX_NUMBER_ATTEMPTS; attempt += 1) {
    const candidate = generateTrackingNumber();
    if ((await store.get('parcels', candidate)) === undefined) {
      trackingNumber = candidate;
      break;
    }
  }
  if (trackingNumber === null) {
    throw new HttpError(500, 'internal', 'Could not allocate a unique tracking number');
  }
  const now = new Date().toISOString();
  const parcel = {
    id: randomUUID(),
    trackingNumber,
    status: 'label_created',
    ...(payload.recipient !== null ? { recipient: payload.recipient } : {}),
    ...(payload.note !== null ? { note: payload.note } : {}),
    createdAt: now,
    updatedAt: now,
  };
  await store.put('parcels', trackingNumber, parcel);
  return parcel;
}

// Resolve a tracking number to its parcel record, or null when unknown or
// malformed. Non-throwing variant — the /t HTML surface redirects back
// instead of answering 404 JSON.
export async function lookupParcel(plugins, trackingNumber) {
  if (typeof trackingNumber !== 'string' || !TRACKING_NUMBER_PATTERN.test(trackingNumber)) {
    return null;
  }
  return plugins.store.get('parcels', trackingNumber);
}

// Throwing variant for the JSON API.
export async function findParcelOrFail(plugins, trackingNumber) {
  const parcel = await lookupParcel(plugins, trackingNumber);
  if (!parcel) {
    throw new HttpError(404, 'parcel_not_found', `No parcel found for tracking number '${trackingNumber}'`);
  }
  return parcel;
}

// The parcel's event timeline, oldest first. Events live in their own
// collection and reference the parcel by id.
export async function getTimeline(plugins, parcel) {
  const events = await plugins.store.list('events');
  return events
    .filter((event) => event.parcelId === parcel.id)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}