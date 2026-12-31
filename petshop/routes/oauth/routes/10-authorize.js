// GET|POST /api/v3/oauth/authorize — implicit-grant login page and token
// redirect. Both methods share the path, so they live in one route module.

import { Router } from 'express';
import { authorizeGet, authorizePost } from '../oauth.service.js';

const router = Router();

router.get('/', authorizeGet);
router.post('/', authorizePost);

export default { path: '/authorize', router };