// DELETE /api/v3/user/:username — soft-delete a user (owner session required).

import { Router } from 'express';
import { deleteUser } from '../user.service.js';

const router = Router();

router.delete('/:username', deleteUser);

export default { path: '/', router };