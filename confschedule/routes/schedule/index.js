// Schedule domain root — mounts at /conferences/:conferenceId/schedule.
//
// Self-mounting per the simpleexpress domain-architecture skill. The mount
// path carries :conferenceId, which Express consumes at the mount boundary,
// so the router opts into mergeParams to deliver it to the routes.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router({ mergeParams: true });
await createApp(router, import.meta.dirname);

export default { path: '/conferences/:conferenceId/schedule', router };