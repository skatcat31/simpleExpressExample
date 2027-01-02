// Sessions domain root — mounts at /conferences/:conferenceId/sessions.
//
// Self-mounting per the simpleexpress domain-architecture skill. The mount
// path carries :conferenceId, which Express consumes at the mount boundary,
// so the router opts into mergeParams; child modules opt in too, and the
// domain's snapshot middleware copies the params into res.locals.params.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router({ mergeParams: true });
await createApp(router, import.meta.dirname);

export default { path: '/conferences/:conferenceId/sessions', router };