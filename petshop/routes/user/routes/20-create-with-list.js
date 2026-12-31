// POST /api/v3/user/createWithList — bulk create users from an array.
// Mounted before the /:username modules so the literal path wins.

import { Router } from 'express';
import { createUsersWithListInput } from '../user.service.js';

const router = Router();

router.post('/', createUsersWithListInput);

export default { path: '/createWithList', router };