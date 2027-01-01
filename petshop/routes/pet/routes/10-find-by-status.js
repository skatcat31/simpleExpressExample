// GET /api/v3/pet/findByStatus — list pets by status.
// Mounted before the /:petId modules so the literal path wins.

import { Router } from 'express';
import { findPetsByStatus } from '../pet.service.js';

const router = Router();

router.get('/', findPetsByStatus);

export default { path: '/findByStatus', router };