// Validation for the carrier-scan append payload. Pure functions, no
// Express. Event codes are checked against the state machine's vocabulary
// (imported from events.service.js) so a typo'd code fails as a clean 400
// instead of looking like a state machine conflict.

import { HttpError } from '../../errors.js';
import { EVENT_CODES } from './events.service.js';

const MAX_TRACKING_NUMBER_LENGTH = 64;
const MAX_LOCATION_LENGTH = 200;
const MAX_NOTE_LENGTH = 500;

function requiredString(value, field, maxLength) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, 'invalid_request', `'${field}' is required`);
  }
  if (value.length > maxLength) {
    throw new HttpError(400, 'invalid_request', `'${field}' must be at most ${maxLength} characters`);
  }
  return value.trim();
}

function optionalString(value, field, maxLength) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_request', `'${field}' must be a string`);
  }
  if (value.length > maxLength) {
    throw new HttpError(400, 'invalid_request', `'${field}' must be at most ${maxLength} characters`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function validateAppendEvent(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object');
  }
  const knownFields = new Set(['trackingNumber', 'code', 'location', 'note']);
  for (const key of Object.keys(body)) {
    if (!knownFields.has(key)) {
      throw new HttpError(400, 'invalid_request', `Unknown field '${key}'`);
    }
  }
  const trackingNumber = requiredString(body.trackingNumber, 'trackingNumber', MAX_TRACKING_NUMBER_LENGTH);
  if (typeof body.code !== 'string' || !EVENT_CODES.includes(body.code)) {
    throw new HttpError(400, 'invalid_request', `'code' must be one of: ${EVENT_CODES.join(', ')}`);
  }
  return {
    trackingNumber,
    code: body.code,
    location: optionalString(body.location, 'location', MAX_LOCATION_LENGTH),
    note: optionalString(body.note, 'note', MAX_NOTE_LENGTH),
  };
}