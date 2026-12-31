// GET /api/v3/user/:username — get a user by name (owner session required).
//
// The :username segment is registered on this module's own router: Express 5
// scopes req.params to the router that matched the layer, so mount-path
// params would not reach the handler.

import { Router } from 'express';
import { getUserByName } from '../user.service.js';

const router = Router();

router.get('/:username', getUserByName);

export default { path: '/', router };