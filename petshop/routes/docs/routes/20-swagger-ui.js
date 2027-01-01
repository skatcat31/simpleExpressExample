// /docs — Swagger UI. Serves the UI at /docs/ and redirects /docs to it.
// Pure wiring (no handler logic), so it lives directly in the route module.

import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';

const router = Router();

router.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/docs') {
    res.redirect('/docs/');
    return;
  }
  next();
});

router.use(
  '/docs',
  swaggerUi.serveWithOptions({ redirect: false }),
  swaggerUi.setup(null, {
    swaggerOptions: {
      url: '/openapi.json',
      persistAuthorization: true,
      validatorUrl: null,
      oauth2RedirectUrl: '/docs/oauth2-redirect.html',
    },
  }),
);

export default { path: '/', router };