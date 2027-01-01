// DELETE /api/v3/pet/:petId — delete a pet.
// The :petId mount param reaches the handler via the mergeParams opt-in.

import { Router } from 'express';
import { deletePet } from '../pet.service.js';

const router = Router({ mergeParams: true });

router.delete('/', deletePet);

export default { path: '/:petId', router };