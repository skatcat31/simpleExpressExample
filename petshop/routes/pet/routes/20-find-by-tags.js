// GET /api/v3/pet/findByTags — list pets by tags.
// Mounted before the /:petId modules so the literal path wins.

import { Router } from 'express';
import { findPetsByTags } from '../pet.service.js';

const router = Router();

router.get('/', findPetsByTags);

export default { path: '/findByTags', router };