// IdP signing-key lifecycle: the encrypted keypair at data/keys/idp-signing.key
// must never be silently replaced when it is corrupt or malformed — that
// would invalidate every issued token without warning.
//
// Test order matters: the first test corrupts the key file BEFORE the first
// JWKS/token request, so the app is forced down the load-failure path.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { bootApp, request } from './helpers.js';

const env = await bootApp();
after(() => env.cleanup());

const keyFile = path.join(process.env.DATA_DIR, 'keys', 'idp-signing.key');

test('a corrupt signing key file fails the JWKS endpoint and is never replaced', async () => {
  await mkdir(path.dirname(keyFile), { recursive: true });
  await writeFile(keyFile, 'this-is-not-an-encrypted-key-record', 'utf8');

  const res = await request(env.baseUrl, '/idp/.well-known/jwks.json');
  assert.equal(res.status, 500);

  // Fail-closed: the corrupt file is left untouched (no silent re-key).
  const raw = await readFile(keyFile, 'utf8');
  assert.equal(raw, 'this-is-not-an-encrypted-key-record');
});

test('a valid encrypted keypair loads and publishes its public JWK', async () => {
  const { calculateJwkThumbprint, exportJWK, generateKeyPair } = await import('jose');
  const { encryptString } = await import('../plugins/crypto.js');
  const pair = await generateKeyPair('ES256', { extractable: true });
  const privateJwk = await exportJWK(pair.privateKey);
  const publicJwk = await exportJWK(pair.publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  await writeFile(keyFile, encryptString(JSON.stringify({ kid, privateJwk, publicJwk })), 'utf8');

  const jwks = await request(env.baseUrl, '/idp/.well-known/jwks.json');
  assert.equal(jwks.status, 200);
  assert.equal(jwks.json.keys.length, 1);
  assert.equal(jwks.json.keys[0].kid, kid);
  assert.equal(jwks.json.keys[0].alg, 'ES256');

  // Token issuance works again with the restored key material.
  const token = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'dr.foster', password: 'demo-password' },
  });
  assert.equal(token.status, 200);
  assert.equal(typeof token.json.access_token, 'string');
});

test('a malformed signing key record is rejected, not regenerated', async () => {
  const { encryptString } = await import('../plugins/crypto.js');
  // Decryptable JSON that is missing required fields.
  await writeFile(keyFile, encryptString(JSON.stringify({ kid: 'only-a-kid' })), 'utf8');

  // A fresh module instance (cache-busted import) so `cached` is not reused.
  const signing = (await import('../idp/plugins/signing.js?malformed=1')).default;
  await assert.rejects(() => signing.getJwks(), /malformed signing key record/);
});