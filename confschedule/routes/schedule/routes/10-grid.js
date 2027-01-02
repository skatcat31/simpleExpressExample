// GET /conferences/:conferenceId/schedule — the day x room grid.
//
// ?day=YYYY-MM-DD restricts the grid to a single conference day. Unknown
// conferences 404; a ?day= that is not one of the conference's days is a
// 400 with a clear message.

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';
import { buildGrid } from '../schedule.service.js';

const router = Router({ mergeParams: true });

router.get('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const conferenceId = req.params.conferenceId;
  const conference = await store.get('conferences', conferenceId);
  if (!conference) {
    throw new HttpError(404, `Conference ${conferenceId} not found`);
  }

  const day = req.query.day;
  if (day !== undefined && !conference.days.includes(day)) {
    throw new HttpError(
      400,
      `Unknown day "${day}" for ${conference.name}. Expected one of: ${conference.days.join(', ')}`,
    );
  }

  const sessions = await store.list('sessions');
  const grid = buildGrid(conference, sessions, day === undefined ? {} : { days: [day] });
  res.render('schedule/grid', {
    conference,
    grid,
    selectedDay: day ?? null,
  });
});

export default { path: '/', router };