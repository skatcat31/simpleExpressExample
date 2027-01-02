// GET /t/:trackingNumber — the result page: current status plus timeline.
// Unknown tracking numbers redirect back to the form with an error instead
// of rendering a 404 (the whole surface stays human-friendly; the JSON API
// is where structured errors live).

import { Router } from 'express';
import { getTimeline, lookupParcel } from '../../parcels/parcels.service.js';

const router = Router();

router.get('/:trackingNumber', async (req, res, next) => {
  try {
    const plugins = req.app.locals.plugins;
    const parcel = await lookupParcel(plugins, req.params.trackingNumber);
    if (!parcel) {
      res.redirect(302, '/t?error=not_found');
      return;
    }
    const timeline = await getTimeline(plugins, parcel);
    res.render('track-result', { parcel, timeline });
  } catch (error) {
    next(error);
  }
});

export default { path: '/', router };