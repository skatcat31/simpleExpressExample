// GET /webhooks/deliveries — authenticated view of the delivery log: one
// record per delivery attempt (subscription, url, status, attempt number,
// outcome, last error), newest first.

import { Router } from 'express';

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const { store } = req.app.locals.plugins;
    const deliveries = await store.list('deliveries');
    deliveries.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id));
    res.status(200).json({ deliveries });
  } catch (error) {
    next(error);
  }
});

export default { path: '/deliveries', router };