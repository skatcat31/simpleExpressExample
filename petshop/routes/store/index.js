// Store domain root — mounts at /api/v3/store.
//
// Self-mounting per the simpleexpress domain-architecture skill: the recursive
// createApp loads this folder's routes/ and middleware/ conventions onto a
// fresh Router; store.service.js (colocated handlers) is never scanned.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/api/v3/store', router };