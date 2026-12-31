// POST /idp/revoke — RFC 7009-style token revocation (simplified).
//
// The caller presents a currently-valid access token; the endpoint verifies
// it (signature/iss/aud through the JWKS — token possession is the proof,
// the demo IdP has no client registry) and denylists its jti until the
// token's natural expiry. The FHIR surface checks the denylist on every
// authenticated request, so a revoked token stops working immediately even
// though JWTs are otherwise stateless.
//
// Simplifications vs RFC 7009: no client authentication (whoever holds a
// valid token may revoke it), and denylist entries are purged lazily once
// the token's exp has passed — an expired token needs no denylist entry.

import Ajv from 'ajv';
import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';
import audit from '../../../plugins/audit.js';
import store from '../../../plugins/store.js';
import { verifyRawToken } from '../../../plugins/tokens.js';

const ajv = new Ajv({ allErrors: false });
const revokeSchema = ajv.compile({
  type: 'object',
  required: ['token'],
  properties: {
    token: { type: 'string', minLength: 1, maxLength: 8192 },
  },
  additionalProperties: false,
});

// Lazy purge: drop denylist entries whose token has naturally expired, so
// the collection cannot grow without bound. Runs on every revocation.
async function purgeExpired(nowSeconds) {
  for (const entry of await store.list('revokedTokens')) {
    if (
      typeof entry?.jti === 'string' &&
      typeof entry?.exp === 'number' &&
      entry.exp <= nowSeconds
    ) {
      await store.delete('revokedTokens', entry.jti);
    }
  }
}

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    if (!revokeSchema(req.body)) {
      throw new HttpError(400, 'A "token" string is required', {
        oauthError: 'invalid_request',
      });
    }

    let payload;
    try {
      payload = await verifyRawToken(req.body.token);
    } catch {
      // Invalid, forged, or already-expired tokens answer 400 (RFC 7009):
      // nothing was denylisted, and the response never explains why.
      throw new HttpError(400, 'The token could not be revoked', {
        oauthError: 'invalid_request',
      });
    }

    await purgeExpired(Math.floor(Date.now() / 1000));
    await store.put('revokedTokens', payload.jti, {
      jti: payload.jti,
      exp: payload.exp,
      revokedAt: new Date().toISOString(),
    });

    await audit.record({
      actor: { sub: payload.sub, role: payload.role },
      action: 'token.revoked',
      outcome: 'success',
    });

    res.json({ revoked: true });
  } catch (error) {
    next(error);
  }
});

export default { path: '/revoke', router };