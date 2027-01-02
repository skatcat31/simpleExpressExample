// POST /events — authenticated carrier scan append. Drives the state
// machine: an illegal transition is a 409 with { error: { code, message } },
// and a successful scan schedules webhook fan-out for the new status.

import { Router } from 'express';
import { findParcelOrFail } from '../../parcels/parcels.service.js';
import { scheduleStatusChange } from '../../webhooks/webhooks.service.js';
import { appendEvent, toStatusChange } from '../events.service.js';
import { validateAppendEvent } from '../events.schema.js';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const plugins = req.app.locals.plugins;
    const payload = validateAppendEvent(req.body);
    const parcel = await findParcelOrFail(plugins, payload.trackingNumber);
    const { parcel: updated, event } = await appendEvent(plugins, parcel, payload.code, payload);
    // Fire-and-forget: delivery runs in the background queue and can never
    // affect this response.
    scheduleStatusChange(plugins, toStatusChange(updated, event));
    res.status(201).json({ parcel: updated, event });
  } catch (error) {
    next(error);
  }
});

export default { path: '/', router };