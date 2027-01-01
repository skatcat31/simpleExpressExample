// FHIR search-parameter parsing for the Claim / ClaimResponse surfaces.
//
// Supported parameters (all declared in the CapabilityStatement):
//   - patient  (reference) — parsed in the claim routes themselves;
//   - created  (date)      — bare FHIR date (exact date-part match) or a
//                            ge/le/gt/lt-prefixed date, compared against the
//                            date part of the resource's created dateTime;
//   - insurer  (reference) — bare Organization id or Organization/{id};
//   - _count / page        — pagination: _count (default 20, capped at 100)
//                            and an opaque base64url page cursor holding the
//                            result offset.
//
// Malformed values answer 400 (OperationOutcome on the FHIR surface). The
// next-page link is always built from the configured public base URL — never
// from the request's Host header.

import { HttpError } from '../../lib/errors.js';
import { isSafeId } from './fhir.service.js';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CREATED_PREFIXES = ['ge', 'le', 'gt', 'lt'];

// Shape alone lets impossible dates (2027-13-99) through; round-trip through
// Date to require a real calendar day.
function isCalendarDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Query values must be single strings; repeated parameters (arrays) are
// rejected rather than silently picking one.
function singleValue(query, name) {
  const value = query[name];
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value) || typeof value !== 'string') {
    throw new HttpError(400, `${name} must be a single string value`, { issueCode: 'invalid' });
  }
  return value;
}

// Parse `created`: bare date or ge/le/gt/lt-prefixed date.
export function parseCreatedParam(value) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'created must be a single string value', { issueCode: 'invalid' });
  }
  let op = 'eq';
  let rest = value;
  for (const prefix of CREATED_PREFIXES) {
    if (value.startsWith(prefix)) {
      op = prefix;
      rest = value.slice(prefix.length);
      break;
    }
  }
  if (!DATE_RE.test(rest) || !isCalendarDate(rest)) {
    throw new HttpError(
      400,
      'created must be a FHIR date (YYYY-MM-DD), optionally prefixed with ge/le/gt/lt',
      { issueCode: 'invalid' },
    );
  }
  return { op, date: rest };
}

// Compare a resource's created dateTime against a parsed created filter.
// The comparison uses the date part only (FHIR date search semantics on a
// dateTime element).
export function matchesCreatedFilter(created, filter) {
  if (filter === undefined) {
    return true;
  }
  const datePart = typeof created === 'string' ? created.slice(0, 10) : '';
  if (!DATE_RE.test(datePart)) {
    return false;
  }
  switch (filter.op) {
    case 'eq':
      return datePart === filter.date;
    case 'ge':
      return datePart >= filter.date;
    case 'le':
      return datePart <= filter.date;
    case 'gt':
      return datePart > filter.date;
    case 'lt':
      return datePart < filter.date;
    default:
      return false;
  }
}

// Parse `insurer`: bare Organization id or Organization/{id}.
export function parseInsurerParam(value) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'insurer must be a single string value', { issueCode: 'invalid' });
  }
  const id = value.startsWith('Organization/') ? value.slice('Organization/'.length) : value;
  if (id.includes('/') || !isSafeId(id)) {
    throw new HttpError(400, 'insurer must reference an Organization', { issueCode: 'invalid' });
  }
  return id;
}

// Parse `_count` (default DEFAULT_PAGE_SIZE, capped at MAX_PAGE_SIZE) and the
// opaque `page` cursor (base64url-encoded non-negative offset).
export function parsePagination(query) {
  let count = DEFAULT_PAGE_SIZE;
  const rawCount = singleValue(query, '_count');
  if (rawCount !== undefined) {
    const parsed = Number.parseInt(rawCount, 10);
    if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(parsed) || parsed < 1) {
      throw new HttpError(400, '_count must be a positive integer', { issueCode: 'invalid' });
    }
    count = Math.min(parsed, MAX_PAGE_SIZE);
  }

  let offset = 0;
  const rawPage = singleValue(query, 'page');
  if (rawPage !== undefined) {
    const decoded = Buffer.from(rawPage, 'base64url').toString('utf8');
    if (!/^\d+$/.test(decoded)) {
      throw new HttpError(400, 'page is not a valid pagination cursor', { issueCode: 'invalid' });
    }
    offset = Number.parseInt(decoded, 10);
  }
  return { count, offset };
}

// Build the next-page link for a searchset Bundle. Only the configured public
// origin is used (the request's Host header is never echoed); the caller's
// own filters carry over, _count/page are replaced.
export function buildNextLink({ origin, path, query, offset, count }) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (key === '_count' || key === 'page' || value === undefined) {
      continue;
    }
    params.append(key, String(value));
  }
  params.set('_count', String(count));
  params.set('page', encodePageCursor(offset + count));
  return `${origin}${path}?${params.toString()}`;
}

export function encodePageCursor(offset) {
  return Buffer.from(String(offset)).toString('base64url');
}

export default {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  parseCreatedParam,
  matchesCreatedFilter,
  parseInsurerParam,
  parsePagination,
  buildNextLink,
  encodePageCursor,
};
