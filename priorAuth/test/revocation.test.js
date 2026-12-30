// Token revocation (M6): POST /idp/revoke denylists a token's jti until its
// natural expiry, and the FHIR auth middleware enforces the denylist on
// every authenticated request — a revoked token stops working immediately
// even though JWTs are otherwise stateless. Simplifications vs RFC 7009:
// no client authentication (token possession is the proof), and expired
// denylist entries are purged lazily on each revocation.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  bootApp,
  demoTokens,
  forgeToken,
  request,
} from './helpers.js';

let env;
let tokens;

// Bypass the helper's per-user token cache: revocation tests need tokens
// with their own jti that they can burn without poisoning other tests.
async function freshToken(username) {
  const res = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username, password: 'demo-password' },
  });
  assert.equal(res.status, 200);
  return res.json.access_token;
}

function jtiOf(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).jti;
}

function revoke(token) {
  return request(env.baseUrl, '/idp/revoke', { method: 'POST', body: { token } });
}

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
});

after(async () => {
  await env.cleanup();
});

test('a revoked token is rejected on the FHIR surface immediately', async () => {
  const token = await freshToken('dr.foster');
  const before = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(before.status, 200);

  const revoked = await revoke(token);
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.json, { revoked: true });

  const after = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(after.status, 401);
  assert.equal(after.json.resourceType, 'OperationOutcome');

  // Other tokens (different jti) are unaffected.
  const other = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.foster });
  assert.equal(other.status, 200);

  // A revoked payer token cannot decide either.
  const reviewer = await freshToken('payer.meridian');
  assert.equal((await revoke(reviewer)).status, 200);
  const denied = await request(env.baseUrl, '/fhir/R4/Claim', { token: reviewer });
  assert.equal(denied.status, 401);
});

test('revoking twice is idempotent', async () => {
  const token = await freshToken('dr.alvarez');
  assert.deepEqual((await revoke(token)).json, { revoked: true });
  // The token is now revoked, but still cryptographically valid — re-revoking
  // succeeds without duplicating the denylist entry.
  const again = await revoke(token);
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { revoked: true });
  const entries = await env.store.list('revokedTokens');
  assert.equal(entries.filter((entry) => entry.jti === jtiOf(token)).length, 1);
});

test('malformed revoke requests are 400 plain-JSON oauth errors', async () => {
  for (const body of [
    {},
    { token: 42 },
    { token: '' },
    { token: 'x'.repeat(8193) },
    { token: 'anything', extra: true },
  ]) {
    const res = await request(env.baseUrl, '/idp/revoke', { method: 'POST', body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
    assert.equal(res.json.error, 'invalid_request');
    assert.equal(res.json.resourceType, undefined); // IdP surface: plain JSON.
  }
  // No body at all.
  const bare = await request(env.baseUrl, '/idp/revoke', { method: 'POST' });
  assert.equal(bare.status, 400);
  assert.equal(bare.json.error, 'invalid_request');
});

test('unverifiable tokens cannot be revoked and explain nothing', async () => {
  const jtisBefore = (await env.store.list('revokedTokens')).map((entry) => entry.jti);

  const candidates = [
    'not a jwt',
    await forgeToken(
      { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
      { freshKey: true },
    ),
    await forgeToken(
      { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
      { expired: true },
    ),
    await forgeToken(
      { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
      { issuer: 'http://evil.example.com/idp' },
    ),
  ];
  for (const token of candidates) {
    const res = await revoke(token);
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_request');
    // RFC 7009 posture: the response never explains why.
    assert.equal(res.json.error_description, 'The token could not be revoked');
  }
  const jtisAfter = (await env.store.list('revokedTokens')).map((entry) => entry.jti);
  assert.deepEqual(jtisAfter, jtisBefore);
});

test('openid-configuration declares the revocation endpoint', async () => {
  const res = await request(env.baseUrl, '/idp/.well-known/openid-configuration');
  assert.equal(res.status, 200);
  assert.equal(res.json.revocation_endpoint, `${env.baseUrl}/idp/revoke`);
  assert.equal(res.json.token_endpoint, `${env.baseUrl}/idp/token`);
});

test('expired denylist entries are purged lazily on each revocation', async () => {
  const now = Math.floor(Date.now() / 1000);
  await env.store.put('revokedTokens', 'jti-expired', {
    jti: 'jti-expired',
    exp: now - 60,
    revokedAt: new Date(now * 1000 - 120_000).toISOString(),
  });
  await env.store.put('revokedTokens', 'jti-future', {
    jti: 'jti-future',
    exp: now + 3600,
    revokedAt: new Date().toISOString(),
  });

  const token = await freshToken('dr.foster');
  assert.equal((await revoke(token)).status, 200);

  const jtis = (await env.store.list('revokedTokens')).map((entry) => entry.jti);
  assert.ok(!jtis.includes('jti-expired'), 'expired entries must be purged');
  assert.ok(jtis.includes('jti-future'), 'live entries must survive');
  assert.ok(jtis.includes(jtiOf(token)), 'the new entry must be present');
});

test('revocations are audited with the token holder as actor', async () => {
  const token = await freshToken('dr.alvarez');
  await revoke(token);
  await request(env.baseUrl, '/fhir/R4/Claim', { token }); // trigger auth.failed

  const { decryptString } = await import('../plugins/crypto.js');
  const raw = await readFile(path.join(process.env.DATA_DIR, 'audit', 'audit.log.jsonl'), 'utf8');
  const entries = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(decryptString(line)));

  const revocation = entries.findLast((entry) => entry.action === 'token.revoked');
  assert.ok(revocation, 'expected a token.revoked audit entry');
  assert.equal(revocation.actor.sub, 'acct-alvarez');
  assert.equal(revocation.outcome, 'success');

  const failure = entries.findLast(
    (entry) => entry.action === 'auth.failed' && entry.outcome === 'revoked',
  );
  assert.ok(failure, 'expected an auth.failed(revoked) audit entry');
  assert.equal(failure.actor.sub, 'acct-alvarez');
});