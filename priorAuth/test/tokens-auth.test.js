// Authentication matrix: strict JWT verification (plugins/tokens.js),
// the FHIR auth middleware (routes/fhir/middleware/10-auth.js), and the mock
// IdP endpoints (routes/idp/routes/*). Every token-level failure must be a
// generic 401; identity that no longer holds is a 403.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  bootApp,
  demoTokens,
  forgeToken,
  request,
} from './helpers.js';

let env;
let tokens;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
});

after(async () => {
  await env.cleanup();
});

// --- bearer header parsing ------------------------------------------------

test('missing or malformed Authorization headers are 401', async () => {
  for (const header of [undefined, 'Bearer', 'Bearer ', 'Basic abc', 'Token xyz']) {
    const res = await request(env.baseUrl, '/fhir/R4/Claim', {
      headers: header === undefined ? {} : { authorization: header },
    });
    assert.equal(res.status, 401, String(header));
    assert.equal(res.json.resourceType, 'OperationOutcome');
  }
});

test('bearer scheme is case-insensitive', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/Claim', {
    headers: { authorization: `bearer ${tokens.foster}` },
  });
  assert.equal(res.status, 200);
});

// --- cryptographic verification matrix -------------------------------------

test('expired tokens are rejected', async () => {
  const token = await forgeToken(
    { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
    { expired: true },
  );
  const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 401);
});

test('wrong issuer and wrong audience are rejected', async () => {
  const wrongIss = await forgeToken(
    { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
    { issuer: 'http://evil.example.com/idp' },
  );
  const wrongAud = await forgeToken(
    { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
    { audience: 'some-other-api' },
  );
  for (const token of [wrongIss, wrongAud]) {
    const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
    assert.equal(res.status, 401);
  }
});

test('tokens missing required claims are rejected', async () => {
  const base = { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' };
  const noJti = await forgeToken(base, { noJti: true });
  const noRole = await forgeToken({ sub: base.sub, scope: base.scope, practitioner: base.practitioner, office: base.office }, {});
  const noScope = await forgeToken({ sub: base.sub, role: base.role, practitioner: base.practitioner, office: base.office }, {});
  for (const token of [noJti, noRole, noScope]) {
    const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
    assert.equal(res.status, 401);
  }
});

test('tokens signed with an unknown key (kid) are rejected', async () => {
  const token = await forgeToken(
    { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
    { freshKey: true },
  );
  const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 401);
});

test('algorithm confusion (RS256) is rejected', async () => {
  const token = await forgeToken(
    { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-foster', office: 'org-riverside' },
    { algorithm: 'RS256' },
  );
  const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 401);
});

// --- claim-vs-store consistency --------------------------------------------

test('token role that contradicts the account is rejected', async () => {
  const token = await forgeToken(
    { sub: 'acct-foster', role: 'payerReviewer', scope: 'pa.review', payer: 'org-meridian' },
    {},
  );
  const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 401);
});

test('link claims that contradict the account are rejected', async () => {
  const token = await forgeToken(
    { sub: 'acct-foster', role: 'provider', scope: 'pa.submit', practitioner: 'prov-alvarez', office: 'org-riverside' },
    {},
  );
  const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 401);
});

test('tokens for unknown or disabled accounts are rejected', async () => {
  const ghost = await forgeToken(
    { sub: 'acct-ghost', role: 'member', scope: 'member.read', member: 'member-alice' },
    {},
  );
  let res = await request(env.baseUrl, '/fhir/R4/Claim', { token: ghost });
  assert.equal(res.status, 401);

  const account = await env.store.get('accounts', 'acct-foster');
  await env.store.put('accounts', 'acct-foster', { ...account, status: 'disabled' });
  res = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.foster });
  assert.equal(res.status, 401);
  await env.store.put('accounts', 'acct-foster', account);
  res = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.foster });
  assert.equal(res.status, 200);
});

// --- IdP endpoints -----------------------------------------------------------

test('metadata is public; jwks publishes the ES256 signing key', async () => {
  const meta = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.fhirVersion, '4.0.1');

  const jwks = await request(env.baseUrl, '/idp/.well-known/jwks.json');
  assert.equal(jwks.status, 200);
  assert.equal(jwks.json.keys.length, 1);
  assert.equal(jwks.json.keys[0].alg, 'ES256');
  assert.equal(jwks.json.keys[0].crv, 'P-256');
  assert.ok(jwks.json.keys[0].kid);

  const config = await request(env.baseUrl, '/idp/.well-known/openid-configuration');
  assert.equal(config.status, 200);
  assert.equal(config.json.issuer, `${env.baseUrl}/idp`);
  assert.ok(config.json.token_endpoint.endsWith('/token'));
  assert.deepEqual(config.json.id_token_signing_alg_values_supported, ['ES256']);
});

test('token endpoint: strict schema, bad credentials, disabled accounts', async () => {
  // Schema violations.
  for (const body of [{ username: 'dr.foster' }, { password: 'demo-password' }, { username: '', password: 'x' }, {}]) {
    const res = await request(env.baseUrl, '/idp/token', { method: 'POST', body });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_request');
  }

  // Unknown username and wrong password: same generic 401 (no enumeration).
  const unknown = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'nobody', password: 'demo-password' },
  });
  const wrong = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'dr.foster', password: 'wrong-password' },
  });
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.json.error, 'invalid_grant');
  assert.equal(wrong.json.error, 'invalid_grant');

  // Disabled account: 403 with its own oauth error.
  const account = await env.store.get('accounts', 'acct-foster');
  await env.store.put('accounts', 'acct-foster', { ...account, status: 'disabled' });
  const disabled = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'dr.foster', password: 'demo-password' },
  });
  assert.equal(disabled.status, 403);
  await env.store.put('accounts', 'acct-foster', account);

  // A role without configured scopes cannot get a token.
  const weird = await env.store.get('accounts', 'acct-omar');
  await env.store.put('accounts', 'acct-omar', { ...weird, role: 'observer' });
  const noScopes = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'member.omar', password: 'demo-password' },
  });
  assert.equal(noScopes.status, 403);
  await env.store.put('accounts', 'acct-omar', weird);
});

test('issued tokens carry role-specific link claims', async () => {
  const res = await request(env.baseUrl, '/idp/token', {
    method: 'POST',
    body: { username: 'dr.foster', password: 'demo-password' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.token_type, 'Bearer');
  assert.ok(res.json.expires_in > 0);
  assert.equal(res.json.scope, 'pa.submit pa.inquire pa.subscribe');
});