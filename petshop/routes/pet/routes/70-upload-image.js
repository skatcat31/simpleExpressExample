// POST /api/v3/pet/:petId/uploadImage — upload a pet image.

import { Router } from 'express';
import { uploadImage } from '../pet.service.js';

const router = Router();

router.post('/:petId/uploadImage', uploadImage);

export default { path: '/', router };