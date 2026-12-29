import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';

const spec = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', '..', 'openapi.json'), 'utf8'),
);

const router = Router();

router.get('/openapi.json', (req, res) => {
  const document = structuredClone(spec);
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  document.components.securitySchemes.petstore_auth.flows.implicit.authorizationUrl = `${baseUrl}/api/v3/oauth/authorize`;
  res.json(document);
});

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

export default {
  path: '/',
  router,
};
