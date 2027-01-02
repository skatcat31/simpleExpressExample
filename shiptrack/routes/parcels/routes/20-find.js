// GET /parcels/:trackingNumber — public JSON lookup (no auth). Returns the
// parcel's current status plus its full event timeline.

import { Router } from 'express';
import { findParcelOrFail, getTimeline } from '../parcels.service.js';

const router = Router();

router.get('/:trackingNumber', async (req, res, next) => {
  try {
    const plugins = req.app.locals.plugins;
    const parcel = await findParcelOrFail(plugins, req.params.trackingNumber);
    const timeline = await getTimeline(plugins, parcel);
    res.status(200).json({ parcel, timeline });
  } catch (error) {
    next(error);
  }
});

export default { path: '/', router };