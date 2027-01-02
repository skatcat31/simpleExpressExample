// GET/POST /conferences/:conferenceId/sessions/new — the public submission
// form.
//
// GET renders the empty form; POST validates (sessions.schema.js), rejects
// room-slot conflicts against published sessions (409, schedule domain's
// rule), resolves speaker names to existing or newly created speaker
// records, stores the session as "submitted", and redirects to the session
// page with a ?flash=submitted banner. Validation failures re-render the
// form inline (422) with the submitted values preserved.

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';
import { findConflict } from '../../schedule/schedule.service.js';
import { validateSubmission } from '../sessions.schema.js';

const router = Router({ mergeParams: true });

async function loadConference(store, conferenceId) {
  const conference = await store.get('conferences', conferenceId);
  if (!conference) {
    throw new HttpError(404, `Conference ${conferenceId} not found`);
  }
  return conference;
}

router.get('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const conference = await loadConference(store, req.params.conferenceId);
  res.render('sessions/submit', { conference, errors: [], values: {} });
});

router.post('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const conference = await loadConference(store, req.params.conferenceId);

  const { errors, values, speakerNames } = validateSubmission(req.body, conference);
  if (errors.length > 0) {
    res.status(422).render('sessions/submit', { conference, errors, values });
    return;
  }

  // Conflict rule (schedule domain): the requested room-slot must not
  // overlap an existing published session in the same room.
  const sessions = await store.list('sessions');
  const conflict = findConflict(
    {
      conferenceId: conference.id,
      day: values.day,
      room: values.room,
      start: values.start,
      end: values.end,
    },
    sessions,
  );
  if (conflict) {
    res.status(409).render('sessions/submit', {
      conference,
      errors: [
        {
          field: 'start',
          message: `That slot overlaps "${conflict.title}" (${conflict.day}, ${conflict.start}-${conflict.end} in ${conflict.room}).`,
        },
      ],
      values,
    });
    return;
  }

  // Reuse speakers by case-insensitive name; create the rest. Newly created
  // speakers join the in-memory list so duplicate names within one
  // submission resolve to the same record.
  const speakers = await store.list('speakers');
  let nextSpeakerId = await store.nextId('speakers');
  const speakerIds = [];
  for (const name of speakerNames) {
    const existing = speakers.find(
      (speaker) => speaker.name.toLowerCase() === name.toLowerCase(),
    );
    if (existing) {
      speakerIds.push(existing.id);
      continue;
    }
    const speaker = { id: String(nextSpeakerId), name, bio: '' };
    await store.put('speakers', speaker.id, speaker);
    speakers.push(speaker);
    speakerIds.push(speaker.id);
    nextSpeakerId += 1;
  }

  const session = {
    id: String(await store.nextId('sessions')),
    conferenceId: String(conference.id),
    title: values.title,
    abstract: values.abstract,
    speakerIds,
    day: values.day,
    room: values.room,
    start: values.start,
    end: values.end,
    status: 'submitted',
    submittedAt: new Date().toISOString(),
    publishedAt: null,
  };
  await store.put('sessions', session.id, session);
  res.redirect(`/conferences/${conference.id}/sessions/${session.id}?flash=submitted`);
});

export default { path: '/new', router };