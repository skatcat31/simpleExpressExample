// Terminal error handler. Express identifies error handlers by their
// four-argument signature.
//
// HttpError carries the status the route chose for an expected failure;
// anything else becomes a 500. 404s render the not-found page, other
// failures render the generic error page. Client-facing messages: 4xx keeps
// the error's own message (written for clients); 5xx is generic, and the
// detail only goes to the server log.

import { errorStatus } from '../lib/errors.js';

function clientMessage(error, status) {
  if (status >= 500) {
    return 'Something went wrong on our side. Please try again.';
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
    if (status >= 500) {
      // Server-side detail only, never in the response.
      console.error('[confschedule]', error?.message);
    }
    if (status === 404) {
      res.status(404).render('errors/404', { message: clientMessage(error, status) });
      return;
    }
    res.status(status).render('errors/error', {
      status,
      message: clientMessage(error, status),
    });
  },
};