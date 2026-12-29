import { Router } from 'express';
import {
  createUser,
  createUsersWithListInput,
  deleteUser,
  getUserByName,
  updateUser,
} from './handlers.js';
import login from './login.js';
import logout from './logout.js';

const router = Router();

router.post('/', createUser);
router.post('/createWithList', createUsersWithListInput);
router.post('/login', login);
router.get('/logout', logout);
router.get('/:username', getUserByName);
router.put('/:username', updateUser);
router.delete('/:username', deleteUser);

export default {
  path: '/api/v3/user',
  router,
};
