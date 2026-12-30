// Shared HTTP error and FHIR OperationOutcome helpers.
//
// Two error surfaces:
//   - FHIR paths (/fhir/R4/*) answer errors with OperationOutcome resources
//   - every other path answers with a plain JSON { message } body
//
// Diagnostics are written for clients; unexpected errors are replaced with a
// generic message and never leak internals (OWASP: error handling).

export class HttpError extends Error {
  constructor(status, diagnostics, options = {}) {
    super(diagnostics || `HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.diagnostics = diagnostics;
    this.issueCode = options.issueCode;
    // FHIR OperationOutcome expression (e.g. "Claim.use") when applicable.
    this.expression = Array.isArray(options.expression) ? options.expression : undefined;
    // OAuth-style error responses for the identity provider surface.
    this.oauthError = options.oauthError;
  }
}

const ISSUE_BY_STATUS = {
  400: 'invalid',
  401: 'security',
  403: 'forbidden',
  404: 'notfound',
  405: 'processing',
  409: 'processing',
  412: 'processing',
  413: 'invalid',
  415: 'invalid',
  429: 'processing',
  500: 'exception',
  502: 'exception',
  503: 'exception',
};

export function issueTypeFor(status, issueCode) {
  return issueCode || ISSUE_BY_STATUS[status] || 'exception';
}

export function operationOutcome(issues) {
  return {
    resourceType: 'OperationOutcome',
    issue: issues.map((issue) => {
      const entry = {
        severity: issue.severity || 'error',
        code: issue.code || 'processing',
      };
      if (issue.diagnostics) {
        entry.diagnostics = issue.diagnostics;
      }
      if (issue.details) {
        entry.details = issue.details;
      }
      if (Array.isArray(issue.expression) && issue.expression.length > 0) {
        entry.expression = issue.expression;
      }
      return entry;
    }),
  };
}

export default { HttpError, issueTypeFor, operationOutcome };
