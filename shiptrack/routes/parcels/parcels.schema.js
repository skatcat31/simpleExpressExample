// Validation for the parcel creation payload. Pure functions, no Express —
// unit-testable on their own. Every failure is an HttpError(400,
// 'invalid_request') rendered by middleware/90-errors.js.

import { HttpError } from '../../errors.js';

const MAX_RECIPIENT_LENGTH = 120;
const MAX_NOTE_LENGTH = 500;

function optionalString(value, field, maxLength) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_request', `'${field}' must be a string`);
  }
  if (value.length > maxLength) {
    throw new HttpError(400, 'invalid_request', `'${field}' must be at most ${maxLength} characters`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function validateCreateParcel(body) {
  if (body === undefined || body === null) {
    return { recipient: null, note: null };
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object');
  }
  const knownFields = new Set(['recipient', 'note']);
  for (const key of Object.keys(body)) {
    if (!knownFields.has(key)) {
      throw new HttpError(400, 'invalid_request', `Unknown field '${key}'`);
    }
  }
  return {
    recipient: optionalString(body.recipient, 'recipient', MAX_RECIPIENT_LENGTH),
    note: optionalString(body.note, 'note', MAX_NOTE_LENGTH),
  };
}