// Mount the mock identity-provider sub-app at /idp.
//
// SimpleExpress sub-apps are mounted through convention route modules so
// they land *before* the main app's after-middleware (404/error handlers).
// The sub-app loads its own routes/plugins; shared plugins are reused by
// direct ESM import inside the sub-app.

import path from 'node:path';
import { createApp } from 'simpleexpress';

const subApp = await createApp(path.join(import.meta.dirname, '..', 'idp'));

export default { path: '/idp', router: subApp };