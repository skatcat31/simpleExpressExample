// Attack-surface suite: privilege escalation, path traversal, stale/misbound
// JWT data, and cross-member claim manipulation. Written red-first against
// the pre-hardening code, then kept green as the fixes land.
//
// The attacks mirror the security review that produced this file:
//   - traversal payloads on every :id route (store-keyed and not), plus the
//     `patient` query parameter;
//   - Host-header injection into response fullUrls;
//   - tokens whose scope claim exceeds the role's scope map;
//   - ClaimUpdate bundles that validate as one member/payer but mutate
//     another claim (the context-swap / laundering attack);
//   - cancel semantics: coverage lapse must never block withdrawing a
//     request, while updates keep live-coverage validation;
//   - Coverage/identifier consistency (beneficiary/payor, system+value).

import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import {
  MEMBER_VALUES,
  bootApp,
  buildSubmitBundle,
  certificationType,
  demoTokens,
  forgeToken,
  request,
  submitParts,
} from './helpers.js';

const INFO_CHANGED = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged';

let env;
let tokens;

before(async () => {
  env = await bootApp({
    env: { PA_RATE_TOKEN_PER_MIN: '1000', PA_RATE_GLOBAL_PER_MIN: '5000' },
  });
  tokens = await demoTokens(env.baseUrl);
});

after(async () => {
  await env.cleanup();
});

// --- helpers ------------------------------------------------------------------

function claimOf(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

function withItemExtension(bundle, extension) {
  const claim = claimOf(bundle);
  // Append rather than replace: profile-claim requires every item to carry the
  // serviceItemRequestType/certificationType extensions, so the update marker
  // is added alongside them.
  claim.item = claim.item.map((item) => ({
    ...item,
    extension: [...(item.extension ?? []), extension],
  }));
  return bundle;
}

function cancelRequestBundle(claimId, options = {}) {
  const bundle = buildSubmitBundle({ claimId, ...options });
  claimOf(bundle).extension = [certificationType('3')];
  return bundle;
}

async function readAuditLog() {
  const auditFile = path.join(process.env.DATA_DIR, 'audit', 'audit.log.jsonl');
  const { decryptString } = await import('../plugins/crypto.js');
  const raw = await readFile(auditFile, 'utf8');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(decryptString(line)));
}

async function dataDirFileCount() {
  const entries = await readdir(env.store.dataDir, { recursive: true });
  return entries.length;
}

// Raw HTTP client: bypasses WHATWG URL normalization (which would strip
// encoded dot segments client-side) and allows custom Host headers.
function rawRequest(pathname, token, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: new URL(env.baseUrl).port,
        path: pathname,
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, ...headers },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// --- 1. traversal ----------------------------------------------------------------

test('traversal payloads on every :id route are 4xx, never 5xx', async () => {
  // Encoded forms survive URL normalization and reach the route parameters.
  const payloads = [
    '%2E%2E', // decodes to ".."
    '.%2E', // decodes to ".." as well
    '%2E%2E%2F%2E%2E%2Fetc%2Fpasswd', // ../../etc/passwd
    'a%00b', // embedded NUL
    'x'.repeat(65), // over-length
    'foo%2Fbar', // embedded separator
  ];
  const routes = [
    { target: (id) => `/fhir/R4/Claim/${id}`, token: tokens.foster },
    { target: (id) => `/fhir/R4/ClaimResponse/${id}`, token: tokens.foster },
    {
      target: (id) => `/fhir/R4/Claim/${id}/$review`,
      method: 'POST',
      body: { decision: 'approve' },
      token: tokens.meridian,
    },
    { target: (id) => `/fhir/R4/Subscription/${id}`, token: tokens.foster },
    { target: (id) => `/fhir/R4/Subscription/${id}`, method: 'DELETE', token: tokens.foster },
    { target: (id) => `/fhir/R4/Patient/${id}`, token: tokens.alice },
    { target: (id) => `/fhir/R4/Coverage/${id}`, token: tokens.alice },
    { target: (id) => `/fhir/R4/Organization/${id}`, token: tokens.foster },
    { target: (id) => `/fhir/R4/Practitioner/${id}`, token: tokens.foster },
    { target: (id) => `/fhir/R4/PractitionerRole/${id}`, token: tokens.foster },
  ];

  const before = await dataDirFileCount();
  for (const payload of payloads) {
    for (const route of routes) {
      const res = await request(env.baseUrl, route.target(payload), {
        token: route.token,
        method: route.method ?? 'GET',
        body: route.body,
      });
      const label = `${route.method ?? 'GET'} ${route.target(payload)}`;
      assert.ok(
        res.status === 400 || res.status === 404,
        `${label} answered ${res.status} (expected 400/404)`,
      );
      assert.equal(res.json?.resourceType, 'OperationOutcome', label);
    }
  }
  const after = await dataDirFileCount();
  assert.equal(after, before, 'traversal attempts must not create or remove files');

  // The fetch-based payloads above can be normalized away client-side (the
  // URL parser strips encoded dot segments). A raw client — curl
  // --path-as-is, a script — sends literal dot segments that reach the
  // router: those must be answered cleanly too, never a store-layer 500.
  for (const target of ['/fhir/R4/Claim/..', '/fhir/R4/Claim/.', '/fhir/R4/ClaimResponse/..', '/fhir/R4/Subscription/..']) {
    const res = await rawRequest(target, tokens.foster);
    assert.ok(
      res.status === 400 || res.status === 404,
      `GET ${target} answered ${res.status} (expected 400/404)`,
    );
    assert.equal(JSON.parse(res.body).resourceType, 'OperationOutcome', target);
  }
});

test('patient query parameter rejects traversal shapes', async () => {
  for (const patient of ['%2E%2E', 'Patient/%2E%2E', 'Patient/foo%2Fbar', '..']) {
    const res = await request(env.baseUrl, `/fhir/R4/Claim?patient=${patient}`, {
      token: tokens.foster,
    });
    assert.equal(res.status, 400, patient);
  }
  // A member querying with traversal must not fall through to 200/404 leaks.
  const memberQuery = await request(env.baseUrl, '/fhir/R4/Claim?patient=%2E%2E', {
    token: tokens.alice,
  });
  assert.equal(memberQuery.status, 400);
});

// --- 2. host-header injection ------------------------------------------------------

test('response fullUrls use the configured origin, never the Host header', async () => {
  // Establish a claim so the search has entries.
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);

  const raw = await rawRequest('/fhir/R4/Claim', tokens.foster, { host: 'evil.example' });

  assert.equal(raw.status, 200);
  assert.ok(!raw.body.includes('evil.example'), 'Host header must not appear in the response');
  const bundle = JSON.parse(raw.body);
  assert.ok(bundle.entry.length >= 1, 'expected at least one search entry');
  for (const entry of bundle.entry) {
    assert.ok(
      entry.fullUrl.startsWith(`${env.baseUrl}/fhir/R4/`),
      `fullUrl must use the configured origin: ${entry.fullUrl}`,
    );
  }
});

// --- 3. scope/role escalation --------------------------------------------------------

test('tokens whose scope claim exceeds the role map are rejected', async () => {
  const overGrants = [
    {
      sub: 'acct-foster',
      role: 'provider',
      scope: 'pa.submit pa.review',
      practitioner: 'prov-foster',
      office: 'org-riverside',
    },
    {
      sub: 'acct-meridian-reviewer',
      role: 'payerReviewer',
      scope: 'pa.review pa.submit',
      payer: 'org-meridian',
    },
    {
      sub: 'acct-alice',
      role: 'member',
      scope: 'member.read pa.review',
      member: 'member-alice',
    },
  ];
  for (const claims of overGrants) {
    const token = await forgeToken(claims, {});
    const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
    assert.equal(res.status, 401, claims.scope);
  }
});

test('scope subsets of the role map still work', async () => {
  // Downgraded (not escalated) scopes stay valid: the provider can still
  // inquire even though this token lacks pa.submit/pa.subscribe.
  const token = await forgeToken(
    {
      sub: 'acct-foster',
      role: 'provider',
      scope: 'pa.inquire',
      practitioner: 'prov-foster',
      office: 'org-riverside',
    },
    {},
  );
  const res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 200);
});

test('payer reviewers cannot submit, subscribe, or read member records', async () => {
  const operations = [
    ['/fhir/R4/Claim/$submit', 'POST', buildSubmitBundle({ date: SEED_DATES.demoServiceDate })],
    ['/fhir/R4/Subscription', 'POST', { criteria: 'ClaimResponse', endpoint: `${env.baseUrl}/demo/webhook` }],
    ['/fhir/R4/Subscription', 'GET', undefined],
    ['/fhir/R4/Patient/member-alice', 'GET', undefined],
  ];
  for (const [target, method, body] of operations) {
    const res = await request(env.baseUrl, target, { token: tokens.meridian, method, body });
    assert.equal(res.status, 403, `${method} ${target}`);
  }
});

// --- 4. ClaimUpdate context-swap attacks (finding A) ---------------------------------

test('ClaimUpdate cannot swap the claim subject to another member', async () => {
  // Alice's claim, submitted while her current span is active.
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // Terminate alice's current span: any honest update for alice must now fail
  // coverage validation. A bundle that validates as OMAR (still covered)
  // must not be able to launder an update into alice's claim.
  const span = await env.store.get('paySpans', 'span-alice-ppo-current');
  await env.store.put('paySpans', 'span-alice-ppo-current', { ...span, status: 'terminated' });
  try {
    const swapBundle = buildSubmitBundle({
      claimId,
      memberId: 'member-omar',
      memberValue: MEMBER_VALUES['member-omar'],
      date: SEED_DATES.demoServiceDate,
      code: '70551',
    });
    withItemExtension(swapBundle, { url: INFO_CHANGED, valueCode: 'changed' });
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: swapBundle,
    });
    assert.equal(res.status, 400, 'cross-member update must be rejected');
    assert.match(res.json.issue[0].diagnostics, /same patient and insurer/);

    // The stored claim is untouched: still a 93458 line, still pended.
    const stored = await env.store.get('claims', claimId);
    assert.equal(stored.resource.item[0].productOrService.coding[0].code, '93458');
    assert.equal(stored.state.decisions[1], 'pended');
  } finally {
    await env.store.put('paySpans', 'span-alice-ppo-current', span);
  }
});

test('ClaimUpdate cannot swap the claim payer', async () => {
  // Raman (Summit) submits Lena's Cascade claim.
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-lena',
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.demoServiceDate,
    }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // An update bundle that validates as ALICE on Meridian (Summit participates
  // in the Meridian PPO, so it passes validation on its own) must not be able
  // to modify Lena's Cascade claim.
  const swapBundle = buildSubmitBundle({
    claimId,
    memberId: 'member-alice',
    memberValue: MEMBER_VALUES['member-alice'],
    payer: 'org-meridian',
    practitioner: 'prov-raman',
    code: '93458',
    date: SEED_DATES.demoServiceDate,
  });
  withItemExtension(swapBundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: swapBundle,
  });
  assert.equal(res.status, 400, 'cross-payer update must be rejected');
  assert.match(res.json.issue[0].diagnostics, /same patient and insurer/);

  const stored = await env.store.get('claims', claimId);
  assert.equal(stored.resource.item[0].productOrService.coding[0].code, '80053');
});

test('ClaimUpdate identity checks reject mismatched bundle shapes', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const updateFor = (mutate) => {
    const bundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate });
    withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
    mutate(bundle);
    return bundle;
  };

  // patient must stay a Patient reference inside the bundle.
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateFor((bundle) => {
      claimOf(bundle).patient = { reference: 'Coverage/coverage-member-alice' };
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must reference a Patient/);

  // insurer must stay an Organization reference inside the bundle.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateFor((bundle) => {
      claimOf(bundle).insurer = { reference: 'Coverage/coverage-member-alice' };
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must reference an Organization/);

  // an unknown practitioner in the bundle is rejected...
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateFor((bundle) => {
      const practitionerEntry = bundle.entry.find(
        (entry) => entry.resource.resourceType === 'Practitioner',
      );
      practitionerEntry.resource.id = 'prov-ghost';
      claimOf(bundle).provider = { reference: 'Practitioner/prov-ghost' };
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known practitioner/);

  // ...and so is a provider that is not the authenticated submitter.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.alvarez,
    method: 'POST',
    body: updateFor(() => {}),
  });
  assert.equal(res.status, 403);
  assert.match(res.json.issue[0].diagnostics, /practitioner identity/);

  // an update whose patient identifier no longer resolves is rejected...
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateFor((bundle) => {
      const patientEntry = bundle.entry.find(
        (entry) => entry.resource.resourceType === 'Patient',
      );
      patientEntry.resource.identifier = [
        { system: 'http://example.org/fhir/member-id', value: 'MB-GHOST' },
      ];
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known member/);

  // ...and an update whose insurer is an office (not a payer) too.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateFor((bundle) => {
      bundle.entry.push({
        fullUrl: 'urn:uuid:77777777-7777-4777-8777-777777777777',
        resource: { resourceType: 'Organization', id: 'org-riverside' },
      });
      claimOf(bundle).insurer = { reference: 'Organization/org-riverside' };
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /payer organization/);
});

test('updates re-validate items against the stored claim member and plan', async () => {
  // Raman submits Lena's Cascade claim (Summit participates in Cascade).
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-lena',
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.demoServiceDate,
    }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // A service code outside the stored plan's products is rejected.
  const wrongCode = buildSubmitBundle({
    claimId,
    memberId: 'member-lena',
    payer: 'org-cascade',
    practitioner: 'prov-raman',
    code: '99999999',
    date: SEED_DATES.demoServiceDate,
  });
  withItemExtension(wrongCode, { url: INFO_CHANGED, valueCode: 'changed' });
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: wrongCode,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /not a product of the resolved plan/);

  // Terminating the office's participation blocks the next update too —
  // re-verification uses current store state, not submission-time state.
  const participation = await env.store.get('planParticipations', 'part-summit-cascade');
  await env.store.put('planParticipations', 'part-summit-cascade', {
    ...participation,
    status: 'terminated',
  });
  try {
    const bundle = buildSubmitBundle({
      claimId,
      memberId: 'member-lena',
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.demoServiceDate,
    });
    withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
    res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.raman,
      method: 'POST',
      body: bundle,
    });
    assert.equal(res.status, 400);
    assert.match(res.json.issue[0].diagnostics, /active participation/);
  } finally {
    await env.store.put('planParticipations', 'part-summit-cascade', participation);
  }

  // A stored claim whose plan record vanished surfaces as a 500 (like a lost
  // ClaimResponse), never as a silent pass.
  const stored = await env.store.get('claims', claimId);
  await env.store.put('claims', claimId, {
    ...stored,
    state: { ...stored.state, planId: 'plan-nobody' },
  });
  try {
    const orphan = buildSubmitBundle({
      claimId,
      memberId: 'member-lena',
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.demoServiceDate,
    });
    withItemExtension(orphan, { url: INFO_CHANGED, valueCode: 'changed' });
    res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.raman,
      method: 'POST',
      body: orphan,
    });
    assert.equal(res.status, 500);
  } finally {
    await env.store.put('claims', claimId, stored);
  }
});

// --- 5. office-level updates + audit attribution (finding B) --------------------------

test('a same-office colleague may update the claim and is audited as the actor', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // Alvarez works at the same office: office-level authorization (the X12 278
  // trading-partner model) lets him update it, bound to the same subject.
  const bundle = buildSubmitBundle({
    claimId,
    practitioner: 'prov-alvarez',
    code: '70551',
    date: SEED_DATES.demoServiceDate,
  });
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.alvarez,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 200);
  const updated = submitParts(res.json).claim;
  assert.equal(updated.id, claimId);
  assert.equal(updated.item[0].productOrService.coding[0].code, '70551');

  const auditEntries = await readAuditLog();
  const updateEntry = auditEntries.find(
    (entry) => entry.action === 'claim.updated' && entry.resourceId === claimId,
  );
  assert.ok(updateEntry, 'expected a claim.updated audit entry');
  assert.equal(updateEntry.actor.sub, 'acct-alvarez', 'the actual actor must be audited');
});

// --- 6. cancel semantics (finding C) ---------------------------------------------------

test('a cancel succeeds even when coverage has lapsed', async () => {
  // Submit while the current span is live.
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // Coverage lapses (member moves plans). Withdrawing the request must still
  // work — blocking a cancel would leave a stale pended auth alive.
  const span = await env.store.get('paySpans', 'span-alice-ppo-current');
  await env.store.put('paySpans', 'span-alice-ppo-current', { ...span, status: 'terminated' });
  try {
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: cancelRequestBundle(claimId, { date: SEED_DATES.demoServiceDate }),
    });
    assert.equal(res.status, 200, 'cancel must not require live coverage');
    assert.equal(submitParts(res.json).response.status, 'cancelled');

    // But a modification (infoChanged) is now closed: the claim is cancelled.
    const updateBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate });
    withItemExtension(updateBundle, { url: INFO_CHANGED, valueCode: 'changed' });
    const updated = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: updateBundle,
    });
    assert.equal(updated.status, 409, 'a cancelled claim cannot be updated');
  } finally {
    await env.store.put('paySpans', 'span-alice-ppo-current', span);
  }
});

test('updates (not cancels) require live coverage against the stored claim', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const span = await env.store.get('paySpans', 'span-alice-ppo-current');
  await env.store.put('paySpans', 'span-alice-ppo-current', { ...span, status: 'terminated' });
  try {
    const updateBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate });
    withItemExtension(updateBundle, { url: INFO_CHANGED, valueCode: 'changed' });
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: updateBundle,
    });
    assert.equal(res.status, 400);
    assert.match(res.json.issue[0].diagnostics, /No active coverage/);
  } finally {
    await env.store.put('paySpans', 'span-alice-ppo-current', span);
  }
});

test('denied and cancelled claims cannot be cancelled or updated', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const denied = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'deny' },
  });
  assert.equal(denied.status, 200);

  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelRequestBundle(claimId, { date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(res.status, 409);

  // The cancel path is closed for cancelled claims too.
  const second = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDatePlus1 }),
  });
  assert.equal(second.status, 201);
  const secondId = submitParts(second.json).claim.id;
  const cancelled = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelRequestBundle(secondId, { date: SEED_DATES.demoServiceDatePlus1 }),
  });
  assert.equal(cancelled.status, 200);
  const again = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelRequestBundle(secondId, { date: SEED_DATES.demoServiceDatePlus1 }),
  });
  assert.equal(again.status, 409);
});

test('cross-office cancel is existence-hidden', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const bundle = cancelRequestBundle(claimId, {
    date: SEED_DATES.demoServiceDate,
    practitioner: 'prov-raman',
  });
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 404);

  // And the claim is still active afterwards.
  const stored = await env.store.get('claims', claimId);
  assert.equal(stored.state.status, 'active');
});

// --- 7. coverage/identifier consistency (findings D + E) -------------------------------

test('bundle Coverage must belong to the claim patient and payer', async () => {
  const withCoverage = (mutate) => {
    const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
    const coverageEntry = bundle.entry.find(
      (entry) => entry.resource.resourceType === 'Coverage',
    );
    mutate(coverageEntry.resource, bundle);
    return bundle;
  };

  // Beneficiary pointing at another member. The member entry must be present
  // so the bundle's reference closure stays complete (§spec-13); the route's
  // beneficiary cross-check is what rejects it.
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withCoverage((coverage, bundle) => {
      coverage.beneficiary = { reference: 'Patient/member-omar' };
      bundle.entry.push({
        fullUrl: 'urn:uuid:99991111-1111-4111-8111-111111111111',
        resource: { resourceType: 'Patient', id: 'member-omar' },
      });
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /beneficiary/);

  // Payor pointing at another payer org (entry included so the bundle stays
  // reference-complete; the payor cross-check rejects it).
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withCoverage((coverage, bundle) => {
      coverage.payor = [{ reference: 'Organization/org-cascade' }];
      bundle.entry.push({
        fullUrl: 'urn:uuid:99992222-2222-4222-8222-222222222222',
        resource: { resourceType: 'Organization', id: 'org-cascade' },
      });
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /payor/);

  // A coverage reference that resolves to a non-Coverage entry (urn:uuid):
  // the reference resolves within the bundle, but to the wrong resource type.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withCoverage((coverage, bundle) => {
      const patientEntry = bundle.entry.find(
        (entry) => entry.resource.resourceType === 'Patient',
      );
      claimOf(bundle).insurance[0].coverage = { reference: patientEntry.fullUrl };
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /Coverage resource/);
});

test('member identifiers must match on system and value', async () => {
  const withIdentifier = (identifier) => {
    const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
    const patientEntry = bundle.entry.find(
      (entry) => entry.resource.resourceType === 'Patient',
    );
    patientEntry.resource.identifier = [identifier];
    return bundle;
  };

  // Right value, wrong system: a coincidental MRN-style value must not
  // resolve to a member.
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withIdentifier({ system: 'http://hospital.example/mrn', value: 'MB-MER-0001' }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known member/);

  // Right value, an HL7-style system the seed does not use: also rejected.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withIdentifier({
      system: 'http://terminology.hl7.org/CodeSystem/v2-0301',
      value: 'MB-MER-0001',
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known member/);

  // No identifiers at all.
  const noIdentifiers = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  const barePatient = noIdentifiers.entry.find(
    (entry) => entry.resource.resourceType === 'Patient',
  );
  delete barePatient.resource.identifier;
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: noIdentifiers,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known member/);
});