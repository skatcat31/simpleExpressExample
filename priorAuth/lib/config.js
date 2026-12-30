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

// The FHIR sub-app is mounted at /fhir/R4; error handling uses this to decide
// between OperationOutcome and plain JSON error bodies.
export function isFhirPath(url) {
  return typeof url === 'string' && url.startsWith('/fhir/R4');
}

export default {
  TOKEN_TTL_SECONDS,
  CLOCK_TOLERANCE_SECONDS,
  SCOPES_BY_ROLE,
  issuer,
  audience,
  jwksUrl,
  isFhirPath,
};
