// Speakers domain root — mounts at /conferences/:conferenceId/speakers.
//
// Self-mounting per the simpleexpress domain-architecture skill. The mount
// path carries :conferenceId (consumed at the mount boundary), so the router
// opts into mergeParams; the snapshot middleware copies params into
// res.locals.params for templates.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router({ mergeParams: true });
await createApp(router, import.meta.dirname);

export default { path: '/conferences/:conferenceId/speakers', router };