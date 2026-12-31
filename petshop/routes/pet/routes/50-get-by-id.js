// GET /api/v3/pet/:petId — find a pet by id.
//
// The :petId segment is registered on this module's own router (not on the
// mount path): Express 5 scopes req.params to the router that matched the
// layer, so mount-path params would not reach the handler.

import { Router } from 'express';
import { getPetById } from '../pet.service.js';

const router = Router();

router.get('/:petId', getPetById);

export default { path: '/', router };