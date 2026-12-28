import { pathToFileURL } from 'node:url';
import app from './app.js';

export function startServer(port = Number(process.env.PORT) || 3000) {
  const server = app.listen(port, () => {
    console.log(`Petstore listening on http://localhost:${port}`);
  });

  return server;
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  startServer();
}
