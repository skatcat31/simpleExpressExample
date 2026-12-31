// POST /api/v3/pet/:petId — updates a pet in the store with form values.
// The :petId mount param reaches the handler via the mergeParams opt-in.

import { Router } from 'express';
import { updatePetWithForm } from '../pet.service.js';

const router = Router({ mergeParams: true });

router.post('/', updatePetWithForm);

export default { path: '/:petId', router };