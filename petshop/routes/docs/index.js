// Docs domain root — mounts at / (serves /openapi.json and /docs).
//
// Self-mounting per the simpleexpress domain-architecture skill: the recursive
// createApp loads this folder's routes/ and middleware/ conventions onto a
// fresh Router; docs.service.js (colocated handler) is never scanned.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/', router };