// DELETE /api/v3/store/order/:orderId — delete an order.
// The :orderId mount param reaches the handler via the mergeParams opt-in.

import { Router } from 'express';
import { deleteOrder } from '../store.service.js';

const router = Router({ mergeParams: true });

router.delete('/', deleteOrder);

export default { path: '/order/:orderId', router };