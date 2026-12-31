// PUT /api/v3/user/:username — update a user (owner session required).

import { Router } from 'express';
import { updateUser } from '../user.service.js';

const router = Router();

router.put('/:username', updateUser);

export default { path: '/', router };