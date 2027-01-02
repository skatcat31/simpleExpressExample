import path from 'node:path';
import { createApp } from 'simpleexpress';

// createApp scans routes/, middleware/, and plugins/ under this folder and
// mounts everything per the simpleexpress domain-architecture skill.
export const app = await createApp(import.meta.dirname);

// Server-rendered HTML: EJS templates under views/ at the example root.
app.set('view engine', 'ejs');
app.set('views', path.join(import.meta.dirname, 'views'));

app.disable('x-powered-by');

export default app;