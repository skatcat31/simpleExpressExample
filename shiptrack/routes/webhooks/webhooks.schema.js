// Validation for webhook subscription payloads. Pure functions, no Express.
// Filter values are checked against the state machine's vocabulary (imported
// from the events domain) so a typo'd filter fails at creation time instead
// of silently never firing.

import { HttpError } from '../../errors.js';
import { EVENT_CODES } from '../events/events.service.js';

const MAX_URL_LENGTH = 2048;
const MAX_FILTER_ENTRIES = 16;

function parseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, 'invalid_request', "'url' is required");
  }
  if (value.length > MAX_URL_LENGTH) {
    throw new HttpError(400, 'invalid_request', `'url' must be at most ${MAX_URL_LENGTH} characters`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new HttpError(400, 'invalid_request', "'url' must be a valid absolute URL");
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_request', "'url' must be an http(s) URL");
  }
  return value;
}

function parseFilter(value, field) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILTER_ENTRIES) {
    throw new HttpError(
      400,
      'invalid_request',
      `'${field}' must be a non-empty array of up to ${MAX_FILTER_ENTRIES} codes`,
    );
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || !EVENT_CODES.includes(entry)) {
      throw new HttpError(400, 'invalid_request', `'${field}' entries must be one of: ${EVENT_CODES.join(', ')}`);
    }
  }
  return [...new Set(value)];
}

export function validateCreateSubscription(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object');
  }
  const knownFields = new Set(['url', 'events', 'statuses']);
  for (const key of Object.keys(body)) {
    if (!knownFields.has(key)) {
      throw new HttpError(400, 'invalid_request', `Unknown field '${key}'`);
    }
  }
  const events = parseFilter(body.events, 'events');
  const statuses = parseFilter(body.statuses, 'statuses');
  return { url: parseUrl(body.url), events, statuses };
}