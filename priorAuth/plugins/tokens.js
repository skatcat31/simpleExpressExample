// Strict JWT verification for the FHIR surface.
//
// Defenses (OWASP ASVS V2/V3 + API Security Top 10 "Broken Authentication"):
//   - Bearer scheme only;
//   - algorithm allowlist: ES256 only (no algorithm-confusion attacks — an
//     attacker cannot downgrade to RS256/HS256 or "none");
//   - kid lookup through a cached JWKS (created once per JWKS URL, refreshed
//     on a TTL);
//   - exact iss/aud match, exp/nbf with a small clock tolerance;
//   - jti/scope/role claims must be present (requiredClaims);
//   - failures never echo token internals — clients get a generic 401.

import { createRemoteJWKSet, jwtVerify } from 'jose';
import { CLOCK_TOLERANCE_SECONDS, audience, issuer, jwksUrl } from '../lib/config.js';
import { HttpError } from '../lib/errors.js';

const ALLOWED_ALGORITHMS = ['ES256'];
const JWKS_CACHE_TTL_MS = 60_000;

let jwksSet;
let jwksSetUrl;

function getJwksSet() {
  const url = jwksUrl();
  if (!jwksSet || jwksSetUrl !== url) {
    jwksSet = createRemoteJWKSet(new URL(url), {
      cacheMaxAge: JWKS_CACHE_TTL_MS,
      cooldownDuration: 1_000,
    });
    jwksSetUrl = url;
  }
  return jwksSet;
}

export function parseBearerHeader(header) {
  if (typeof header !== 'string') {
    throw new HttpError(401, 'Authentication required', { issueCode: 'login' });
  }
  const match = /^Bearer (.+)$/i.exec(header.trim());
  if (!match || match[1].trim() === '') {
    throw new HttpError(401, 'Authentication required', { issueCode: 'login' });
  }
  return match[1].trim();
}

// Verify a RAW (header-less) JWT and return its payload. The bearer-surface
// wrapper (verifyAccessToken) adds header parsing; the IdP revocation
// endpoint uses the raw form because the token arrives in the JSON body.
// Any failure is a generic 401 — we never reveal which check failed
// (user enumeration / probing).
export async function verifyRawToken(token) {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, getJwksSet(), {
      algorithms: ALLOWED_ALGORITHMS,
      issuer: issuer(),
      audience: audience(),
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    }));
  } catch {
    throw new HttpError(401, 'Invalid or expired token', { issueCode: 'unknown' });
  }
  // Required claims: a token without them is not a valid API credential.
  if (
    typeof payload.jti !== 'string' ||
    payload.jti === '' ||
    typeof payload.scope !== 'string' ||
    typeof payload.role !== 'string' ||
    typeof payload.sub !== 'string' ||
    payload.sub === ''
  ) {
    throw new HttpError(401, 'Invalid or expired token', { issueCode: 'unknown' });
  }
  return payload;
}

export async function verifyAccessToken(header) {
  const token = parseBearerHeader(header);
  return verifyRawToken(token);
}

export default {
  parseBearerHeader,
  verifyAccessToken,
  verifyRawToken,
};