// Terminal error handler. Express identifies error handlers by their
// four-argument signature.
//
// Every error — an expected HttpError or an unexpected failure — leaves as
// { error: { code, message } }. Unexpected 5xx detail is logged server-side
// only and replaced with a generic message (OWASP: error handling);
// body-parser tags malformed/oversized payloads, which map to clean codes.

import { HttpError } from '../errors.js';

const CODE_BY_STATUS = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  429: 'too_many_requests',
};

function resolveStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  return 500;
}

function resolveCode(error, status) {
  if (error instanceof HttpError && typeof error.code === 'string' && error.code !== '') {
    return error.code;
  }
  if (error?.type === 'entity.parse.failed') {
    return 'invalid_json';
  }
  if (error?.type === 'entity.too.large') {
    return 'payload_too_large';
  }
  return CODE_BY_STATUS[status] ?? 'internal';
}

export default {
  after: true,
  // Express identifies error handlers by their four-argument signature.
  middleware(error, req, res, next) {
    if (res.headersSent || res.writableEnded) {
      next(error);
      return;
    }
    const status = resolveStatus(error);
    if (status >= 500 && process.env.NODE_ENV !== 'test') {
      // Server-side detail only, never in the response.
      console.error('[error]', error?.message);
    }
    res.status(status).json({
      error: {
        code: resolveCode(error, status),
        message: status >= 500 ? 'Internal Server Error' : error?.message || 'Request failed',
      },
    });
  },
};