import path from 'node:path';
import { createApp } from 'simpleexpress';

export const app = await createApp(import.meta.dirname);

app.disable('x-powered-by');

// The minimal HTML surface: two EJS templates under views/ (the /t tracking
// form and its result page). The API itself is JSON-only.
app.set('view engine', 'ejs');
app.set('views', path.join(import.meta.dirname, 'views'));

export default app;