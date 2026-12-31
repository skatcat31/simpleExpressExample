// GET /api/v3/store/inventory — pet inventory status counts.

import { Router } from 'express';
import { getInventory } from '../store.service.js';

const router = Router();

router.get('/', getInventory);

export default { path: '/inventory', router };