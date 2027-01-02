// DELETE /webhooks/subscriptions/:id — authenticated cancellation. Cancelling
// marks the subscription inactive (the record is kept for the audit trail);
// it is idempotent and stops all future deliveries.

import { Router } from 'express';
import { HttpError } from '../../../errors.js';

const router = Router();

router.delete('/:id', async (req, res, next) => {
  try {
    const { store } = req.app.locals.plugins;
    const subscription = await store.get('subscriptions', req.params.id);
    if (!subscription) {
      throw new HttpError(404, 'subscription_not_found', `No subscription found for id '${req.params.id}'`);
    }
    const cancelled = { ...subscription, active: false };
    await store.put('subscriptions', subscription.id, cancelled);
    res.status(200).json({ subscription: cancelled });
  } catch (error) {
    next(error);
  }
});

export default { path: '/subscriptions', router };