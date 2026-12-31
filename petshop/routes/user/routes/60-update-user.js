// PUT /api/v3/user/:username — update a user (owner session required).
// The :username mount param reaches the handler via the mergeParams opt-in.

import { Router } from 'express';
import { updateUser } from '../user.service.js';

const router = Router({ mergeParams: true });

router.put('/', updateUser);

export default { path: '/:username', router };