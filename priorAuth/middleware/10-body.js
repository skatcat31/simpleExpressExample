// JSON body parsing with a hard size limit (DoS defense). FHIR clients send
// application/fhir+json, so both JSON content types are accepted. Anything
// larger than 64kb is rejected before parsing.

import express from 'express';

export const BODY_LIMIT = '64kb';

export default {
  before: true,
  middleware: express.json({
    limit: BODY_LIMIT,
    type: ['application/json', 'application/fhir+json'],
  }),
};