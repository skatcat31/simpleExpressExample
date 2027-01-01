// FHIR R4 (Da Vinci PAS-style) domain root — mounts at /fhir/R4.
//
// Self-mounting per the simpleexpress domain-architecture skill: the
// recursive createApp loads this folder's routes/ and middleware/
// conventions onto a fresh Router. Router mode never loads plugins — the
// surface reaches the shared singletons (audit, identity, store, tokens,
// crypto) by direct ESM import, and lib/ helpers the same way.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/fhir/R4', router };