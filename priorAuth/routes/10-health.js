// Liveness probe. Public by design (no PHI, no internals).

import { Router } from 'express';

const router = Router();

router.get('/', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

export default { path: '/healthz', router };