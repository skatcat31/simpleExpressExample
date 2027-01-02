// GET /conferences/:conferenceId — conference detail: name, dates, venue,
// description, the published program grouped by day, and the speakers
// appearing in that program.
//
// The mount path carries :conferenceId; the router opts into mergeParams to
// deliver it to the handler (a plain Router() would see req.params = {}).

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';
import { programByDay } from '../../schedule/schedule.service.js';

const router = Router({ mergeParams: true });

router.get('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const conference = await store.get('conferences', req.params.conferenceId);
  if (!conference) {
    throw new HttpError(404, `Conference ${req.params.conferenceId} not found`);
  }

  const sessions = await store.list('sessions');
  const program = programByDay(conference, sessions);
  const speakerIds = new Set(program.flatMap((group) => group.sessions.flatMap((s) => s.speakerIds)));
  const speakers = (await store.list('speakers')).filter((speaker) => speakerIds.has(speaker.id));

  res.render('conferences/show', { conference, program, speakers });
});

export default { path: '/:conferenceId', router };