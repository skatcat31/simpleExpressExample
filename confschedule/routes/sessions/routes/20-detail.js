// GET /conferences/:conferenceId/sessions/:sessionId — session detail.
//
// Both statuses are viewable here (a submitted session shows a "pending
// review" note), but only published sessions appear in the public schedule
// grid. The ?flash=submitted query param (set by the successful submission
// redirect) renders the thank-you banner.

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';

const router = Router({ mergeParams: true });

router.get('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const { conferenceId, sessionId } = req.params;

  const conference = await store.get('conferences', conferenceId);
  if (!conference) {
    throw new HttpError(404, `Conference ${conferenceId} not found`);
  }
  const session = await store.get('sessions', sessionId);
  if (!session || String(session.conferenceId) !== String(conference.id)) {
    // Existence-hidden: a session from another conference reads as missing.
    throw new HttpError(404, `Session ${sessionId} not found`);
  }

  const speakersById = new Map((await store.list('speakers')).map((s) => [s.id, s]));
  const speakers = session.speakerIds.map((id) => speakersById.get(id)).filter(Boolean);
  const flash = req.query.flash === 'submitted' ? 'submitted' : null;

  res.render('sessions/show', { conference, session, speakers, flash });
});

export default { path: '/:sessionId', router };