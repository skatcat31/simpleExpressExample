import { createApp } from 'simpleexpress';

export const app = await createApp(import.meta.dirname);

app.disable('x-powered-by');

export default app;
