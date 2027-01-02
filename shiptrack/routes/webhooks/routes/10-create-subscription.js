// POST /webhooks/subscriptions — authenticated subscription creation.
// A subscription is { url, events?, statuses? }; the optional filters select
// which status changes are delivered (see webhooks.service.js).

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { validateCreateSubscription } from '../webhooks.schema.js';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const { store } = req.app.locals.plugins;
    const payload = validateCreateSubscription(req.body);
    const subscription = {
      id: randomUUID(),
      url: payload.url,
      ...(payload.events !== undefined ? { events: payload.events } : {}),
      ...(payload.statuses !== undefined ? { statuses: payload.statuses } : {}),
      active: true,
      createdAt: new Date().toISOString(),
    };
    await store.put('subscriptions', subscription.id, subscription);
    res.status(201).json({ subscription });
  } catch (error) {
    next(error);
  }
});

export default { path: '/subscriptions', router };