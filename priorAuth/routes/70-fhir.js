// Mount the FHIR R4 (Da Vinci PAS-style) sub-app at /fhir/R4.
// See routes/60-idp.js for why sub-apps mount via convention route modules.

import path from 'node:path';
import { createApp } from 'simpleexpress';

const subApp = await createApp(path.join(import.meta.dirname, '..', 'fhir'));

export default { path: '/fhir/R4', router: subApp };