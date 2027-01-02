// The /t HTML surface — the parcel tracking form plus its result page.
//
// The folder is named `track` (semantic) but mounts at `/t` per the app
// spec; simpleexpress mounts a domain at the `path` its index.js exports, so
// folder name and URL are independent. The entire HTML surface is these two
// routes and the two EJS templates under views/.

import { Router } from 'express';
import { createApp } from 'simpleexpress';

const router = Router();
await createApp(router, import.meta.dirname);

export default { path: '/t', router };