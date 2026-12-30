// Runtime configuration. Everything is read lazily (at request time, not at
// module load) so tests can set environment variables after importing the app.

export const TOKEN_TTL_SECONDS = 900; // 15 minutes
export const CLOCK_TOLERANCE_SECONDS = 30;

// Least-privilege scopes per role. The mock IdP grants a subset of these.
export const SCOPES_BY_ROLE = {
  provider: ['pa.submit', 'pa.inquire', 'pa.subscribe'],
  payerReviewer: ['pa.review', 'pa.inquire'],
  member: ['member.read'],
};

export function issuer() {
  return process.env.IDP_ISSUER || `http://localhost:${process.env.PORT || 3000}/idp`;
}

export function audience() {
  return process.env.IDP_AUDIENCE || 'prior-auth-api';
}

export function jwksUrl() {
  return process.env.IDP_JWKS_URL || `${issuer()}/.well-known/jwks.json`;
}

// The origin this server publishes in responses (search-bundle fullUrls).
// Never derived from the request's Host header: a hostile Host must not be
// echoed back into responses or delivered webhooks. Read lazily so tests can
// point it at an ephemeral port after listening.
export function publicBaseUrl() {
  const base = process.env.PA_PUBLIC_BASE_URL;
  if (typeof base === 'string' && base !== '') {
    try {
      return new URL(base).origin;
    } catch {
      // Misconfigured base URL: fall through to the PORT-derived origin.
    }
  }
  const port = Number.parseInt(process.env.PORT ?? '', 10);
  const effectivePort = Number.isSafeInteger(port) && port > 0 ? port : 3000;
  return `http://localhost:${effectivePort}`;
}

// The FHIR sub-app is mounted at /fhir/R4; error handling uses this to decide
// between OperationOutcome and plain JSON error bodies.
export function isFhirPath(url) {
  return typeof url === 'string' && url.startsWith('/fhir/R4');
}

// §spec-50: when inquiries suppress claims, the response SHOULD offer an
// alternative mechanism for obtaining the information. Config-driven so an
// operator can point it at their real contact line.
export function suppressionContact() {
  return process.env.PA_SUPPRESSION_CONTACT || '1-800-555-0114';
}

export default {
  TOKEN_TTL_SECONDS,
  CLOCK_TOLERANCE_SECONDS,
  SCOPES_BY_ROLE,
  issuer,
  audience,
  jwksUrl,
  publicBaseUrl,
  isFhirPath,
  suppressionContact,
};
