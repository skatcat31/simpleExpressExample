// POST /api/v3/store/order — place an order.

import { Router } from 'express';
import { placeOrder } from '../store.service.js';

const router = Router();

router.post('/', placeOrder);

export default { path: '/order', router };