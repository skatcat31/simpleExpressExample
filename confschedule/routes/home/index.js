// Home domain root — mounts at "/".
//
// A minimal domain that owns the landing page: the list of upcoming
// conferences. Self-mounting per the simpleexpress domain-architecture
// skill.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/', router };