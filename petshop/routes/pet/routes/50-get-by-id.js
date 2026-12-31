// GET /api/v3/pet/:petId — find a pet by id.
//
// The mount path carries :petId (folder hierarchy mirrors the URL). Express
// consumes mount-path params at the mount boundary, so this router opts into
// mergeParams to deliver them to the handler — a plain Router() would see
// req.params = {}.

import { Router } from 'express';
import { getPetById } from '../pet.service.js';

const router = Router({ mergeParams: true });

router.get('/', getPetById);

export default { path: '/:petId', router };