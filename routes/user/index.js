import { Router } from 'express';
import login from './login.js';
import logout from './logout.js';

const router = Router();

router.get('/login', login);
router.get('/logout', logout);

export default {
  path: '/api/v3/user',
  router,
};
