// POST /conferences/:conferenceId/sessions/:sessionId/publish — the
// organizer-gated workflow endpoint.
//
// The X-Organizer-Key header must equal CONFSCHEDULE_ORGANIZER_KEY (compared
// in constant time). When the env var is unset the endpoint fails closed:
// every request is rejected. This endpoint is curl/CI-facing rather than a
// browser form, so every answer here is JSON: 401 (missing/wrong key), 404
// (unknown session or conference), 409 (already published, or the slot
// conflicts with a published session), or 200 with the published session.

import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { findConflict } from '../../schedule/schedule.service.js';

function keysMatch(expected, provided) {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

const router = Router({ mergeParams: true });

router.post('/', async (req, res) => {
  const { store } = req.app.locals.plugins;

  const expectedKey = process.env.CONFSCHEDULE_ORGANIZER_KEY;
  const providedKey = req.get('x-organizer-key');
  if (!expectedKey || typeof providedKey !== 'string' || !keysMatch(expectedKey, providedKey)) {
    res
      .status(401)
      .json({ error: 'A valid X-Organizer-Key header is required to publish sessions.' });
    return;
  }

  const conference = await store.get('conferences', req.params.conferenceId);
  const session = await store.get('sessions', req.params.sessionId);
  if (!conference || !session || String(session.conferenceId) !== String(conference.id)) {
    res.status(404).json({ error: 'Session not found for this conference.' });
    return;
  }

  if (session.status === 'published') {
    res.status(409).json({ error: `Session "${session.title}" is already published.` });
    return;
  }

  // The session enters the public schedule now: re-check the room-slot
  // against published sessions (the slot may have been taken since the
  // submission).
  const sessions = await store.list('sessions');
  const conflict = findConflict(session, sessions);
  if (conflict) {
    res.status(409).json({
      error: `Cannot publish: the slot overlaps "${conflict.title}" (${conflict.day}, ${conflict.start}-${conflict.end} in ${conflict.room}).`,
    });
    return;
  }

  session.status = 'published';
  session.publishedAt = new Date().toISOString();
  await store.put('sessions', session.id, session);
  res.json({ ok: true, id: String(session.id), status: 'published' });
});

export default { path: '/:sessionId/publish', router };