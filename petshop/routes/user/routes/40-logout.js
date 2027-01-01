// GET /api/v3/user/logout — log the current session out.
// Mounted before the /:username modules so the literal path wins (a GET to
// /logout would otherwise match GET /:username).

import { Router } from 'express';
import { logout } from '../user.service.js';

const router = Router();

router.get('/', logout);

export default { path: '/logout', router };