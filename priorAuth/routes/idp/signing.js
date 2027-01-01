// IdP signing helper: ES256 keypair lifecycle. Colocated in the idp domain —
// router-mode domains never load plugins/ folders, so the token and
// well-known routes import this module directly.
//
// The keypair is generated on first start into data/keys/idp-signing.key
// (encrypted at rest with PA_ENC_KEY like every other secret, file mode
// 0600, gitignored). The public JWK is published at the JWKS endpoint; the
// kid is the JWK thumbprint (RFC 7638), so key rotation is unambiguous.

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
} from 'jose';
import { TOKEN_TTL_SECONDS, audience, issuer } from '../../lib/config.js';
// Direct plugin imports are the one documented exception to the
// req.app.locals.plugins convention: this module sets up the IdP signing key
// at import time, before any request exists, and resolveDataDir is a
// standalone export that the store singleton does not expose.
import { decryptString, encryptString } from '../../plugins/crypto.js';
import { resolveDataDir } from '../../plugins/store.js';

const KEY_FILE = 'idp-signing.key';

let cached;

async function loadOrCreate() {
  if (cached) {
    return cached;
  }
  const dir = path.join(resolveDataDir(), 'keys');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, KEY_FILE);
  try {
    const raw = await readFile(file, 'utf8');
    cached = JSON.parse(decryptString(raw));
    if (!cached?.privateJwk || !cached?.publicJwk || !cached?.kid) {
      throw new Error('malformed signing key record');
    }
    return cached;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      // A corrupt or unreadable key file must not be silently replaced —
      // that would invalidate every issued token without warning.
      if (error.message === 'malformed signing key record') {
        throw error;
      }
      throw new Error(`Cannot load IdP signing key: ${error.message}`);
    }
  }
  const { privateKey, publicKey } = await generateKeyPair('ES256', {
    extractable: true,
  });
  const privateJwk = await exportJWK(privateKey);
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  cached = { kid, privateJwk, publicJwk };
  await writeFile(file, encryptString(JSON.stringify(cached)), { mode: 0o600 });
  await chmod(file, 0o600);
  return cached;
}

export default {
  async getJwks() {
    const key = await loadOrCreate();
    return {
      keys: [
        {
          ...key.publicJwk,
          kid: key.kid,
          alg: 'ES256',
          use: 'sig',
        },
      ],
    };
  },

  // Issue an access token signed with ES256. Standard claims (iss/aud/exp/
  // nbf/iat/jti) are set here; organizational link claims travel in the
  // payload supplied by the token route.
  async issueToken(claims) {
    const key = await loadOrCreate();
    const privateKey = await importJWK(key.privateJwk, 'ES256');
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'ES256', kid: key.kid })
      .setIssuer(issuer())
      .setAudience(audience())
      .setIssuedAt()
      .setNotBefore(new Date())
      // jose v6: numbers are absolute epoch seconds; relative TTLs need the
      // "<seconds>s" string form.
      .setExpirationTime(`${TOKEN_TTL_SECONDS}s`)
      .setJti(randomUUID())
      .sign(privateKey);
  },
};