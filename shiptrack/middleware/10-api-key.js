// Static bearer API key guard for the authenticated management surface.
//
// shiptrack has two surfaces: public tracking (GET /parcels/:trackingNumber
// JSON lookup and the /t HTML pages) and authenticated management (parcel
// creation, carrier scans, webhook subscriptions, delivery log). Everything
// outside the public allowlist requires `Authorization: Bearer <key>` where
// <key> is the SHIPTRACK_API_KEY the server was started with.
//
// Fail-closed: when SHIPTRACK_API_KEY is not configured, every management
// request is rejected (index.js warns at startup). The 401 body is identical
// whether the header is missing, malformed, or wrong — the server never
// reveals which.

import { timingSafeEqual } from 'node:crypto';
import { HttpError } from '../errors.js';

function isPublicRequest(req) {
  // HTML tracking surface: /t and everything under it.
  if (req.path === '/t' || req.path.startsWith('/t/')) {
    return true;
  }
  // Public parcel lookup JSON: GET /parcels/:trackingNumber. Creation
  // (POST /parcels) is exactly '/parcels' and stays authenticated.
  return req.method === 'GET' && req.path.startsWith('/parcels/');
}

function bearerToken(req) {
  const header = req.get('authorization') ?? '';
  const match = /^bearer[ \t]+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function keysEqual(provided, expected) {
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
}

export default {
  before: true,
  middleware: (req, res, next) => {
    if (isPublicRequest(req)) {
      next();
      return;
    }
    const expected = process.env.SHIPTRACK_API_KEY;
    const provided = bearerToken(req);
    if (!expected || provided === null || !keysEqual(provided, expected)) {
      next(new HttpError(401, 'unauthorized', 'Valid SHIPTRACK_API_KEY bearer token required'));
      return;
    }
    next();
  },
};