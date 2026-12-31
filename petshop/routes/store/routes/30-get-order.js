// GET /api/v3/store/order/:orderId — find an order by id.
//
// The :orderId segment is registered on this module's own router: Express 5
// scopes req.params to the router that matched the layer, so mount-path
// params would not reach the handler.

import { Router } from 'express';
import { getOrderById } from '../store.service.js';

const router = Router();

router.get('/:orderId', getOrderById);

export default { path: '/order', router };