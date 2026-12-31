// Terminal error handler. Express identifies error handlers by their
// four-argument signature.
//
// Error-handling rules (OWASP): unexpected errors become a generic message
// — internals (stack traces, driver errors, key material) never reach the
// client. FHIR paths always answer with OperationOutcome; the IdP answers
// with OAuth-style {error, error_description}.

import { isFhirPath } from '../lib/config.js';
import { issueTypeFor, operationOutcome } from '../lib/errors.js';

function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  return 500;
}

// Client-facing message: HttpError diagnostics are written for clients;
// anything else below 500 keeps its (safe) message; 5xx is generic.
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
  middleware(error, req, res, next) {
    if (res.headersSent || res.writableEnded) {
      next(error);
      return;
    }
    const status = errorStatus(error);
    if (status >= 500 && process.env.NODE_ENV !== 'test') {
      // Server-side detail only, never in the response.
      console.error('[error]', error?.message);
    }

    if (isFhirPath(req.path)) {
      if (status >= 500) {
        // §spec-39: the FHIR surface never answers 5XX with an
        // OperationOutcome — empty body, detail already logged above.
        // (See routes/fhir/middleware/90-errors.js for the router-level handler.)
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
              diagnostics: clientMessage(error, status),
              ...(Array.isArray(error?.expression) ? { expression: error.expression } : {}),
            },
          ]),
        );
      return;
    }

    if (typeof error?.oauthError === 'string') {
      res.status(status).json({
        error: error.oauthError,
        error_description: clientMessage(error, status),
      });
      return;
    }

    res.status(status).json({ message: clientMessage(error, status) });
  },
};