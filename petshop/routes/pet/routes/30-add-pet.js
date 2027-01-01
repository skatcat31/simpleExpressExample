// POST /api/v3/pet — add a new pet.

import { Router } from 'express';
import { addPet } from '../pet.service.js';

const router = Router();

router.post('/', addPet);

export default { path: '/', router };