// Entry point. Boots the app (plugins initialize at import time, so
// DATA_DIR must be set in the environment before this runs) and listens on
// PORT (default 3000). Graceful shutdown on SIGTERM/SIGINT.

import { pathToFileURL } from 'node:url';

export async function startServer(port) {
  const { app } = await import('./app.js');
  const resolvedPort = Number.isSafeInteger(port) && port > 0 ? port : 3000;
  const server = app.listen(resolvedPort, () => {
    console.log(`confschedule example listening on http://localhost:${resolvedPort}`);
    console.log(
      'Try: /  /conferences/1  /conferences/1/schedule  /conferences/1/sessions/new',
    );
  });
  // Graceful shutdown: close the listener and let the process exit cleanly.
  // A clean exit (rather than a signal kill) also lets tooling flush state
  // such as V8 coverage data.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      server.close();
    });
  }
  return server;
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  try {
    await startServer(Number.parseInt(process.env.PORT ?? '', 10));
  } catch (error) {
    console.error(`confschedule failed to start: ${error.message}`);
    console.error('Check DATA_DIR (must be a writable directory) and try again.');
    process.exitCode = 1;
  }
}