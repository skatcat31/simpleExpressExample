// Security surface: headers, request limits, the 401/403/404 split,
// audit-log integrity (hash chain + encryption at rest + PHI redaction),
// and the error handlers' genericization branches.

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import {
  buildSubmitBundle,
  bootApp,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

let env;
let tokens;
let aliceClaimId;
let omarClaimId;

function mockRes() {
  return {
    headersSent: false,
    writableEnded: false,
    statusCode: null,
    contentType: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(value) {
      this.contentType = value;
      return this;
    },
    send(value) {
      this.body = value;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
    setHeader() {},
  };
}

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);

  const aliceSubmit = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(aliceSubmit.status, 201);
  aliceClaimId = submitParts(aliceSubmit.json).claim.id;

  const omarSubmit = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ memberId: 'member-omar', date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(omarSubmit.status, 201);
  omarClaimId = submitParts(omarSubmit.json).claim.id;
});

after(async () => {
  await env.cleanup();
});

test('security headers on every response, no x-powered-by', async () => {
  const res = await fetch(`${env.baseUrl}/healthz`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('malformed JSON bodies are rejected with OperationOutcome', async () => {
  const res = await fetch(`${env.baseUrl}/fhir/R4/Claim/$submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/fhir+json', authorization: `Bearer ${tokens.foster}` },
    body: '{"resourceType": "Bundle", ,,,',
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.equal(json.resourceType, 'OperationOutcome');
});

test('oversized bodies are rejected before parsing (64kb limit)', async () => {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  const patientEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Patient');
  patientEntry.resource.text = { status: 'additional', div: `<div>${'x'.repeat(100 * 1024)}</div>` };
  const res = await fetch(`${env.baseUrl}/fhir/R4/Claim/$submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/fhir+json', authorization: `Bearer ${tokens.foster}` },
    body: JSON.stringify(bundle),
  });
  assert.equal(res.status, 413);
  const json = await res.json();
  assert.equal(json.resourceType, 'OperationOutcome');
});

test('unknown paths: OperationOutcome on FHIR, JSON elsewhere', async () => {
  const fhir = await request(env.baseUrl, '/fhir/R4/Bogus', { token: tokens.foster });
  assert.equal(fhir.status, 404);
  assert.equal(fhir.json.resourceType, 'OperationOutcome');
  assert.equal(fhir.json.issue[0].code, 'notfound');

  const other = await request(env.baseUrl, '/bogus');
  assert.equal(other.status, 404);
  assert.deepEqual(other.json, { message: 'Not Found' });
});

test('the 401 / 403 / 404 split is exact and existence-hiding', async () => {
  // 401: no credentials.
  const anon = await request(env.baseUrl, '/fhir/R4/Claim');
  assert.equal(anon.status, 401);

  // 403: valid identity, wrong scope.
  const wrongScope = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.alice,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(wrongScope.status, 403);

  // 404: someone else's claim — and indistinguishable from a nonexistent one.
  const others = await request(env.baseUrl, `/fhir/R4/Claim/${omarClaimId}`, { token: tokens.raman });
  assert.equal(others.status, 404);
  const missing = await request(env.baseUrl, '/fhir/R4/Claim/00000000-0000-4000-8000-000000000000', {
    token: tokens.raman,
  });
  assert.equal(missing.status, 404);
  assert.equal(others.json.issue[0].diagnostics, missing.json.issue[0].diagnostics);

  // 200: entitled parties.
  const entitled = await request(env.baseUrl, `/fhir/R4/Claim/${aliceClaimId}`, { token: tokens.foster });
  assert.equal(entitled.status, 200);
});

test('audit log: valid chain, encrypted at rest, no PHI', async () => {
  const verification = await env.audit.verify();
  assert.equal(verification.valid, true);
  assert.ok(verification.count > 0);

  const file = path.join(process.env.DATA_DIR, 'audit', 'audit.log.jsonl');
  const raw = await readFile(file, 'utf8');
  assert.ok(raw.length > 0);
  // Encrypted at rest: nothing readable, no PHI fragments anywhere.
  assert.ok(!raw.includes('claim.submitted'));
  assert.ok(!raw.includes('MB-MER'));
  assert.ok(!raw.includes('demo-password'));
  assert.ok(!raw.includes('Novak'));
  assert.ok(!raw.includes('93458'));

  // Decrypted entries carry identifiers only.
  const { decryptString } = await import('../plugins/crypto.js');
  const entries = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(decryptString(line)));
  assert.ok(entries.some((entry) => entry.action === 'claim.submitted'));
  for (const entry of entries) {
    const serialized = JSON.stringify(entry);
    assert.ok(!serialized.includes('MB-MER'));
    assert.ok(!serialized.includes('Novak'));
  }
});

test('audit log: tampering breaks the hash chain', async () => {
  const file = path.join(process.env.DATA_DIR, 'audit', 'audit.log.jsonl');
  const original = await readFile(file, 'utf8');
  const lines = original.split('\n').filter(Boolean);
  assert.ok(lines.length >= 2);

  try {
    // 1. Flip a byte inside a ciphertext: decryption (and thus verification)
    //    must fail at that line.
    const middle = Math.floor(lines.length / 2);
    const tampered = [...lines];
    const flipped = tampered[middle].split('');
    const index = Math.floor(flipped.length / 2);
    flipped[index] = flipped[index] === 'A' ? 'B' : 'A';
    tampered[middle] = flipped.join('');
    await writeFile(file, `${tampered.join('\n')}\n`, 'utf8');
    let verification = await env.audit.verify();
    assert.equal(verification.valid, false);
    assert.equal(verification.brokenAt, middle);

    // 2. Drop a middle line: the sequence must go non-contiguous. (Tail
    //    truncation — dropping only the LAST line(s) — stays intact for a
    //    forward-only chain; that case is caught by the encrypted tail
    //    anchor, see test/audit-anchor.test.js.)
    const shortened = lines.filter((_, index) => index !== middle);
    await writeFile(file, `${shortened.join('\n')}\n`, 'utf8');
    verification = await env.audit.verify();
    assert.equal(verification.valid, false);
    assert.equal(verification.brokenAt, middle);
  } finally {
    await writeFile(file, original, 'utf8');
    const restored = await env.audit.verify();
    assert.equal(restored.valid, true);
  }
});

test('FHIR error handler: empty-body 5XX (§spec-39), expressions, headersSent passthrough', async () => {
  const { default: handler } = await import('../routes/fhir/middleware/90-errors.js');

  // §spec-39: 5XX carries NO OperationOutcome — empty body, status only.
  const res = mockRes();
  handler.middleware({ status: 500, message: 'db connection exploded' }, { path: '/fhir/R4/Claim' }, res, () => {});
  assert.equal(res.statusCode, 500);
  assert.equal(res.ended, true);
  assert.equal(res.body, null);
  assert.equal(res.contentType, null);

  const withExpression = mockRes();
  handler.middleware(
    { status: 400, diagnostics: 'Bad field', issueCode: 'invalid', expression: ['Claim.use'] },
    { path: '/fhir/R4/Claim' },
    withExpression,
    () => {},
  );
  assert.equal(withExpression.statusCode, 400);
  assert.deepEqual(withExpression.body.issue[0].expression, ['Claim.use']);
  assert.equal(withExpression.body.issue[0].code, 'invalid');

  const passthrough = mockRes();
  passthrough.headersSent = true;
  const error = new Error('late');
  let forwarded;
  handler.middleware(error, { path: '/fhir/R4/Claim' }, passthrough, (caught) => {
    forwarded = caught;
  });
  assert.equal(forwarded, error);
});

test('main error handler: OAuth errors, plain JSON, generic 500s', async () => {
  const { default: handler } = await import('../middleware/90-errors.js');

  const oauth = mockRes();
  handler.middleware(
    { status: 401, oauthError: 'invalid_grant', diagnostics: 'Invalid credentials' },
    { path: '/idp/token' },
    oauth,
    () => {},
  );
  assert.equal(oauth.statusCode, 401);
  assert.deepEqual(oauth.body, { error: 'invalid_grant', error_description: 'Invalid credentials' });

  const plain = mockRes();
  handler.middleware({ status: 400, message: 'nope' }, { path: '/demo/webhook' }, plain, () => {});
  assert.equal(plain.statusCode, 400);
  assert.deepEqual(plain.body, { message: 'nope' });

  const generic = mockRes();
  handler.middleware({ status: 500, message: 'secret internals' }, { path: '/x' }, generic, () => {});
  assert.equal(generic.statusCode, 500);
  assert.deepEqual(generic.body, { message: 'Internal Server Error' });

  const noStatus = mockRes();
  handler.middleware(new Error('weird'), { path: '/x' }, noStatus, () => {});
  assert.equal(noStatus.statusCode, 500);
});