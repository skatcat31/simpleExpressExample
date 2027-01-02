// Conferences domain root — mounts at /conferences.
//
// Self-mounting per the simpleexpress domain-architecture skill: the
// recursive createApp loads this folder's routes/ conventions onto a fresh
// Router. The home page (the conference list) lives in its own small home
// domain at "/".

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/conferences', router };