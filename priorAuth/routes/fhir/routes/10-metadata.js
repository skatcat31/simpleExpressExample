// GET /fhir/R4/metadata — CapabilityStatement. Public by FHIR convention;
// declares every interaction, search parameter, and operation this server
// supports (including the example-specific $review).

import { Router } from 'express';
import { buildCapabilityStatement } from '../../../lib/capability.js';

const router = Router();

router.get('/', (req, res) => {
  res.json(buildCapabilityStatement());
});

export default { path: '/metadata', router };