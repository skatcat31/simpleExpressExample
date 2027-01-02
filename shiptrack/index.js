// Entry point. Listens on PORT (default 3000) with runtime data under
// DATA_DIR (default ./data). The authenticated management surface is driven
// by the static SHIPTRACK_API_KEY bearer key: without it the server starts
// (public tracking keeps working) but fails closed — every management
// request is rejected until a key is configured.

const port = Number.parseInt(process.env.PORT ?? '', 10);

try {
  const { app } = await import('./app.js');
  const server = app.listen(Number.isSafeInteger(port) && port > 0 ? port : 3000, () => {
    console.log(`shiptrack example listening on http://localhost:${port || 3000}`);
  });
  if (!process.env.SHIPTRACK_API_KEY) {
    console.warn(
      'shiptrack: SHIPTRACK_API_KEY is not set — authenticated management endpoints will reject every request until it is configured.',
    );
  }
  // Graceful shutdown: close the listener and let the process exit cleanly.
  // Orchestrators send SIGTERM/SIGINT; a clean exit (rather than a signal
  // kill) also lets tooling flush state such as V8 coverage data.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      server.close();
    });
  }
} catch (error) {
  console.error(`shiptrack failed to start: ${error.message}`);
  process.exitCode = 1;
}