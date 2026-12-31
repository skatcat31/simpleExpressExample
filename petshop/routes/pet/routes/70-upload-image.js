// POST /api/v3/pet/:petId/uploadImage — upload a pet image.
// The :petId mount param reaches the handler via the mergeParams opt-in.

import { Router } from 'express';
import { uploadImage } from '../pet.service.js';

const router = Router({ mergeParams: true });

router.post('/', uploadImage);

export default { path: '/:petId/uploadImage', router };