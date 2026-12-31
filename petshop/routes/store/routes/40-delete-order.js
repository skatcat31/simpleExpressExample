// DELETE /api/v3/store/order/:orderId — delete an order.

import { Router } from 'express';
import { deleteOrder } from '../store.service.js';

const router = Router();

router.delete('/:orderId', deleteOrder);

export default { path: '/order', router };