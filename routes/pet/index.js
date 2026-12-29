import { Router } from 'express';
import {
  addPet,
  deletePet,
  findPetsByStatus,
  findPetsByTags,
  getPetById,
  updatePet,
  updatePetWithForm,
  uploadImage,
} from './handlers.js';

const router = Router();

router.put('/', updatePet);
router.post('/', addPet);
router.get('/findByStatus', findPetsByStatus);
router.get('/findByTags', findPetsByTags);
router.get('/:petId', getPetById);
router.post('/:petId', updatePetWithForm);
router.delete('/:petId', deletePet);
router.post('/:petId/uploadImage', uploadImage);

export default {
  path: '/api/v3/pet',
  router,
};
