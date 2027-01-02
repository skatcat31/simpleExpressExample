// GET /conferences/:conferenceId/speakers/:speakerId — speaker profile with
// their sessions at that conference, sorted by day and start time.

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';

const router = Router({ mergeParams: true });

router.get('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const { conferenceId, speakerId } = req.params;

  const conference = await store.get('conferences', conferenceId);
  if (!conference) {
    throw new HttpError(404, `Conference ${conferenceId} not found`);
  }
  const speaker = await store.get('speakers', speakerId);
  if (!speaker) {
    throw new HttpError(404, `Speaker ${speakerId} not found`);
  }

  const sessions = (await store.list('sessions'))
    .filter(
      (session) =>
        String(session.conferenceId) === String(conference.id) &&
        session.speakerIds.includes(speaker.id),
    )
    .sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start));

  res.render('speakers/show', { conference, speaker, sessions });
});

export default { path: '/:speakerId', router };