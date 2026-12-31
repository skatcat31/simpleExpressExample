// GET /openapi.json — the live OpenAPI document (authorizationUrl rewritten
// to this server's origin).

import { Router } from 'express';
import { getOpenApiJson } from '../docs.service.js';

const router = Router();

router.get('/', getOpenApiJson);

export default { path: '/openapi.json', router };