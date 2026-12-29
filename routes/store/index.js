import { Router } from 'express';
import { deleteOrder, getInventory, getOrderById, placeOrder } from './handlers.js';

const router = Router();

router.get('/inventory', getInventory);
router.post('/order', placeOrder);
router.get('/order/:orderId', getOrderById);
router.delete('/order/:orderId', deleteOrder);

export default {
  path: '/api/v3/store',
  router,
};
