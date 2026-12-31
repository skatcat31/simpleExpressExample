// 404 fallback. Runs after all routes (including the mounted domain folders).
// FHIR paths answer with OperationOutcome; everything else with JSON.

import { isFhirPath } from '../lib/config.js';
import { operationOutcome } from '../lib/errors.js';

export default {
  after: true,
  middleware(req, res, next) {
    if (res.headersSent || res.writableEnded) {
      next();
      return;
    }
    if (isFhirPath(req.path)) {
      res
        .status(404)
        .type('application/fhir+json')
        .send(
          operationOutcome([
            {
              code: 'notfound',
              diagnostics: 'The requested resource is not known on this server.',
            },
          ]),
        );
      return;
    }
    res.status(404).json({ message: 'Not Found' });
  },
};