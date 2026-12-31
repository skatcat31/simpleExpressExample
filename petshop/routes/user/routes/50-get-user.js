// GET /api/v3/user/:username — get a user by name (owner session required).
//
// The mount path carries :username (folder hierarchy mirrors the URL).
// Express consumes mount-path params at the mount boundary, so this router
// opts into mergeParams to deliver them to the handler — a plain Router()
// would see req.params = {}.

import { Router } from 'express';
import { getUserByName } from '../user.service.js';

const router = Router({ mergeParams: true });

router.get('/', getUserByName);

export default { path: '/:username', router };