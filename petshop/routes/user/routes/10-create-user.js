// POST /api/v3/user — create a user (public registration).

import { Router } from 'express';
import { createUser } from '../user.service.js';

const router = Router();

router.post('/', createUser);

export default { path: '/', router };