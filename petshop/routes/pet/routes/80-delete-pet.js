// DELETE /api/v3/pet/:petId — delete a pet.

import { Router } from 'express';
import { deletePet } from '../pet.service.js';

const router = Router();

router.delete('/:petId', deletePet);

export default { path: '/', router };