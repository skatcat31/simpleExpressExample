// POST /api/v3/pet/:petId — updates a pet in the store with form values.

import { Router } from 'express';
import { updatePetWithForm } from '../pet.service.js';

const router = Router();

router.post('/:petId', updatePetWithForm);

export default { path: '/', router };