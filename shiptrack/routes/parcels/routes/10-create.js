// POST /parcels — authenticated parcel creation. Produces the parcel record
// (with a generated tracking number), its initial label_created event, and
// schedules webhook fan-out for the new status.

import { Router } from 'express';
import { recordLabelCreated, toStatusChange } from '../../events/events.service.js';
import { scheduleStatusChange } from '../../webhooks/webhooks.service.js';
import { createParcel } from '../parcels.service.js';
import { validateCreateParcel } from '../parcels.schema.js';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const plugins = req.app.locals.plugins;
    const payload = validateCreateParcel(req.body);
    const parcel = await createParcel(plugins, payload);
    const event = await recordLabelCreated(plugins, parcel);
    // Fan-out is fire-and-forget: scheduling does no I/O and cannot fail the
    // request; matching and delivery run in the background queue.
    scheduleStatusChange(plugins, toStatusChange(parcel, event));
    res.status(201).json({ parcel });
  } catch (error) {
    next(error);
  }
});

export default { path: '/', router };