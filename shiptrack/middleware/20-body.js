// JSON body parsing with a hard size limit (DoS defense). Malformed or
// oversized payloads surface as tagged errors that middleware/90-errors.js
// maps onto the standard { error: { code, message } } body.

import express from 'express';

export const BODY_LIMIT = '64kb';

export default {
  before: true,
  middleware: express.json({
    limit: BODY_LIMIT,
  }),
};