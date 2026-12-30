// Entry point. The app fails CLOSED at startup when PA_ENC_KEY is missing
// (encryption at rest is required, not optional) — the friendly message
// below is the only place that message is printed.

const port = Number.parseInt(process.env.PORT ?? '', 10);

try {
  const { app } = await import('./app.js');
  const server = app.listen(Number.isSafeInteger(port) && port > 0 ? port : 3000, () => {
    console.log(`priorAuth example listening on http://localhost:${port || 3000}`);
    console.log('FHIR base: /fhir/R4   Identity provider: /idp   Metadata: /fhir/R4/metadata');
  });
  // Graceful shutdown: close the listener and let the process exit cleanly.
  // Orchestrators send SIGTERM/SIGINT; a clean exit (rather than a signal
  // kill) also lets tooling flush state such as V8 coverage data.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      server.close();
    });
  }
} catch (error) {
  console.error(`priorAuth failed to start: ${error.message}`);
  console.error('This example encrypts all data at rest and fails closed without PA_ENC_KEY.');
  console.error('Generate one with: openssl rand -base64 32');
  process.exitCode = 1;
}