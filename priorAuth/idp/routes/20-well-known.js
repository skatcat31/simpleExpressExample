// Discovery endpoints: JWKS (public keys for token verification) and a
// minimal OpenID Provider Metadata document. Both are public — that is the
// point of a JWKS endpoint.

import { Router } from 'express';
import { SCOPES_BY_ROLE, issuer } from '../../lib/config.js';
import signing from '../plugins/signing.js';

const router = Router();

router.get('/jwks.json', async (req, res, next) => {
  try {
    res.json(await signing.getJwks());
  } catch (error) {
    next(error);
  }
});

router.get('/openid-configuration', (req, res) => {
  const base = issuer();
  res.json({
    issuer: base,
    token_endpoint: `${base}/token`,
    revocation_endpoint: `${base}/revoke`,
    jwks_uri: `${base}/.well-known/jwks.json`,
    scopes_supported: [...new Set(Object.values(SCOPES_BY_ROLE).flat())],
    id_token_signing_alg_values_supported: ['ES256'],
    // Demo-only: a real IdP would describe its actual grant flows here.
    grant_types_supported: ['password'],
  });
});

export default { path: '/.well-known', router };