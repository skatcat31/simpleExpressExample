// GET /webhooks/subscriptions — authenticated listing, oldest first.

import { Router } from 'express';

const router = Router();

router.get('/', async (req, res, next) => {
  try {
    const { store } = req.app.locals.plugins;
    const subscriptions = await store.list('subscriptions');
    subscriptions.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    res.status(200).json({ subscriptions });
  } catch (error) {
    next(error);
  }
});

export default { path: '/subscriptions', router };