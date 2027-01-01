// Demo-webhook domain root — mounts at /demo/webhook.
//
// Self-mounting per the simpleexpress domain-architecture skill: the
// recursive createApp loads this folder's routes/ conventions onto a fresh
// Router.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/demo/webhook', router };