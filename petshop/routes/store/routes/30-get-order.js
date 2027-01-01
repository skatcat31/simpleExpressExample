// GET /api/v3/store/order/:orderId — find an order by id.
//
// The mount path carries :orderId (folder hierarchy mirrors the URL).
// Express consumes mount-path params at the mount boundary, so this router
// opts into mergeParams to deliver them to the handler — a plain Router()
// would see req.params = {}.

import { Router } from 'express';
import { getOrderById } from '../store.service.js';

const router = Router({ mergeParams: true });

router.get('/', getOrderById);

export default { path: '/order/:orderId', router };