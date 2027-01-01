// Docs domain logic: serves a copy of the OpenAPI document with the implicit
// flow's authorizationUrl rewritten to this server's origin. Colocated per
// the simpleexpress domain-architecture skill — simpleexpress never scans
// this file; routes/10-openapi-json.js imports it.

import { readFileSync } from 'node:fs';
import path from 'node:path';

const spec = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', '..', 'openapi.json'), 'utf8'),
);

export function getOpenApiJson(req, res) {
  const document = structuredClone(spec);
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  document.components.securitySchemes.petstore_auth.flows.implicit.authorizationUrl = `${baseUrl}/api/v3/oauth/authorize`;
  res.json(document);
}