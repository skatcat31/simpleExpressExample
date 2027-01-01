// Demo token endpoint: username/password -> signed ES256 JWT.
//
// A real deployment fronts this with a proper IdP (Keycloak, Entra ID, ...);
// the example keeps a mock IdP as a self-mounting domain folder (routes/idp/)
// so the whole flow is self-contained. Security notes:
//   - scrypt-hashed credentials (never plaintext);
//   - constant work factor even for unknown usernames (dummy hash verify)
//     so response timing does not enable user enumeration;
//   - strict rate limiting on this path (middleware/30-rate-limit.js);
//   - least-privilege scopes per role;
//   - every issuance and failure is audited.

import Ajv from 'ajv';
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { SCOPES_BY_ROLE, TOKEN_TTL_SECONDS } from '../../../lib/config.js';
import { HttpError } from '../../../lib/errors.js';
import signing from '../signing.js';

const ajv = new Ajv({ allErrors: false });
const loginSchema = ajv.compile({
  type: 'object',
  required: ['username', 'password'],
  properties: {
    username: { type: 'string', minLength: 1, maxLength: 100 },
    password: { type: 'string', minLength: 1, maxLength: 200 },
  },
  additionalProperties: false,
});

// Equalizes timing for unknown usernames: we always run one scrypt verify.
// Computed lazily on first login (memoized) so this module imports no plugin
// singletons — the passwords plugin arrives with req.app.locals.plugins.
let dummyHashPromise;
function dummyHash(passwords) {
  dummyHashPromise ??= passwords.hashPassword(randomBytes(32).toString('hex'));
  return dummyHashPromise;
}

function linkClaims(account) {
  const links = account.links ?? {};
  switch (account.role) {
    case 'provider':
      return { practitioner: links.practitionerId, office: links.officeId };
    case 'payerReviewer':
      return { payer: links.payerOrgId };
    case 'member':
      return { member: links.memberId };
    default:
      return {};
  }
}

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const { audit, passwords, store } = req.app.locals.plugins;
    if (!loginSchema(req.body)) {
      throw new HttpError(400, 'username and password are required', {
        oauthError: 'invalid_request',
      });
    }
    const { username, password } = req.body;
    const accounts = await store.list('accounts');
    const account = accounts.find((candidate) => candidate.username === username);

    const ok = await passwords.verifyPassword(
      account?.passwordHash ?? (await dummyHash(passwords)),
      password,
    );
    if (!account || !ok) {
      await audit.record({
        actor: { sub: 'anonymous', role: 'unknown' },
        action: 'token.issued',
        outcome: 'failed-invalid-credentials',
      });
      throw new HttpError(401, 'Invalid credentials', { oauthError: 'invalid_grant' });
    }
    if (account.status !== 'active') {
      await audit.record({
        actor: { sub: account.id, role: account.role },
        action: 'token.issued',
        outcome: 'failed-account-disabled',
      });
      throw new HttpError(403, 'Account is disabled', { oauthError: 'invalid_grant' });
    }

    const scopes = SCOPES_BY_ROLE[account.role];
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new HttpError(403, 'Account role has no API scopes', {
        oauthError: 'invalid_grant',
      });
    }

    const token = await signing.issueToken({
      sub: account.id,
      role: account.role,
      scope: scopes.join(' '),
      ...linkClaims(account),
    });

    await audit.record({
      actor: { sub: account.id, role: account.role },
      action: 'token.issued',
      outcome: 'success',
    });

    res.json({
      access_token: token,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SECONDS,
      scope: scopes.join(' '),
    });
  } catch (error) {
    next(error);
  }
});

export default { path: '/token', router };