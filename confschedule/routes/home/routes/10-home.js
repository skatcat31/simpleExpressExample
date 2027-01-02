// GET / — the landing page: upcoming conferences (endDate on or after
// today), soonest first. The empty state (nothing upcoming) is rendered by
// the view.

import { Router } from 'express';

const router = Router();

router.get('/', async (req, res) => {
  const { store } = req.app.locals.plugins;
  const conferences = (await store.list('conferences')).sort(
    (a, b) => a.startDate.localeCompare(b.startDate) || a.name.localeCompare(b.name),
  );
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = conferences.filter((conference) => conference.endDate >= today);
  res.render('home', { conferences: upcoming });
});

export default { path: '/', router };