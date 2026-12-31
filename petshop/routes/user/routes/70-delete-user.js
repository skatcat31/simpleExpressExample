// DELETE /api/v3/user/:username — soft-delete a user (owner session required).
// The :username mount param reaches the handler via the mergeParams opt-in.

import { Router } from 'express';
import { deleteUser } from '../user.service.js';

const router = Router({ mergeParams: true });

router.delete('/', deleteUser);

export default { path: '/:username', router };