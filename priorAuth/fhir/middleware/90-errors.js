// Terminal error handler for the FHIR surface: 4XX errors become an
// OperationOutcome (FHIR's error resource) with client-facing diagnostics
// only — 401/403/404 keep the example's existence-hiding semantics (404
// covers "not yours" as well as "missing"). 5XX answers with an EMPTY body:
// PAS §spec-39 — a 5XX means the transaction may be temporarily failed
// (service unavailable/timeout, resubmission may succeed) and SHALL NOT
// return an OperationOutcome. Detail is logged server-side only.

import { issueTypeFor, operationOutcome } from '../../lib/errors.js';

function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  return 500;
}

function clientMessage(error) {
  if (typeof error?.diagnostics === 'string' && error.diagnostics !== '') {
    return error.diagnostics;
  }
  if (typeof error?.message === 'string' && error.message !== '') {
    return error.message;
  }
  return 'Request failed';
}

export default {
  after: true,
  // Express identifies error handlers by their four-argument signature.
  // eslint-disable-next-line no-unused-vars
  middleware(error, req, res, next) {
    if (res.headersSent || res.writableEnded) {
      next(error);
      return;
    }
    const status = errorStatus(error);
    if (status >= 500) {
      // §spec-39: no OperationOutcome on 5XX — empty body, detail logged.
      if (process.env.NODE_ENV !== 'test') {
        console.error('[fhir error]', error?.message);
      }
      res.status(status).end();
      return;
    }
    res
      .status(status)
      .type('application/fhir+json')
      .send(
        operationOutcome([
          {
            code: issueTypeFor(status, error?.issueCode),
            diagnostics: clientMessage(error),
            ...(Array.isArray(error?.expression) ? { expression: error.expression } : {}),
          },
        ]),
      );
  },
};