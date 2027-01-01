// POST /api/v3/user/login — log in and issue a session token.
// Mounted before the /:username modules so the literal path wins.

import { Router } from 'express';
import { login } from '../user.service.js';

const router = Router();

router.post('/', login);

export default { path: '/login', router };