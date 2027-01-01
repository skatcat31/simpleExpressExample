// PUT /api/v3/pet — update an existing pet.

import { Router } from 'express';
import { updatePet } from '../pet.service.js';

const router = Router();

router.put('/', updatePet);

export default { path: '/', router };