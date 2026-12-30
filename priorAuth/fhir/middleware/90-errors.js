// Terminal error handler for the FHIR surface: every error becomes an
// OperationOutcome (FHIR's error resource). Client-facing diagnostics only —
// unexpected errors are genericized, and 401/403/404 keep the example's
// existence-hiding semantics (404 covers "not yours" as well as "missing").

import { issueTypeFor, operationOutcome } from '../../lib/errors.js';

function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  return 500;
}

function clientMessage(error, status) {
  if (status >= 500) {
    return 'Internal Server Error';
  }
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
    if (status >= 500 && process.env.NODE_ENV !== 'test') {
      console.error('[fhir error]', error?.message);
    }
    res
      .status(status)
      .type('application/fhir+json')
      .send(
        operationOutcome([
          {
            code: issueTypeFor(status, error?.issueCode),
            diagnostics: clientMessage(error, status),
            ...(Array.isArray(error?.expression) ? { expression: error.expression } : {}),
          },
        ]),
      );
  },
};