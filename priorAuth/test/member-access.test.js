// Member access (HIPAA §164.524 right of access) and reference-resource
// scoping: members see only their own records; providers see their own
// office/practitioner; payer reviewers see their own plan families.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import {
  MEMBER_VALUES,
  bootApp,
  buildSubmitBundle,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

let env;
let tokens;
let aliceClaimId;
let aliceResponseId;
let omarClaimId;
let omarResponseId;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);

  // One claim per member, both submitted by Dr. Foster.
  const aliceSubmit = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(aliceSubmit.status, 201);
  const aliceParts = submitParts(aliceSubmit.json);
  aliceClaimId = aliceParts.claim.id;
  aliceResponseId = aliceParts.response.id;

  const omarSubmit = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ memberId: 'member-omar', date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(omarSubmit.status, 201);
  const omarParts = submitParts(omarSubmit.json);
  omarClaimId = omarParts.claim.id;
  omarResponseId = omarParts.response.id;

  // Keep alice's coverage active regardless of the calendar date.
  const span = await env.store.get('paySpans', 'span-alice-ppo-current');
  await env.store.put('paySpans', 'span-alice-ppo-current', { ...span, activeTo: '2030-12-31' });
});

after(async () => {
  await env.cleanup();
});

test('metadata is public without a token', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(res.status, 200);
  assert.equal(res.json.rest[0].mode, 'server');
});

test('every FHIR endpoint requires authentication', async () => {
  for (const target of [
    '/fhir/R4/Claim',
    `/fhir/R4/Claim/${aliceClaimId}`,
    '/fhir/R4/ClaimResponse',
    '/fhir/R4/Subscription',
    '/fhir/R4/Patient/member-alice',
    '/fhir/R4/Coverage/coverage-member-alice',
  ]) {
    const res = await request(env.baseUrl, target);
    assert.equal(res.status, 401, target);
    assert.equal(res.json.resourceType, 'OperationOutcome');
  }
});

test('members can search and read only their own claims', async () => {
  const search = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-alice', {
    token: tokens.alice,
  });
  assert.equal(search.status, 200);
  assert.equal(search.json.type, 'searchset');
  assert.ok(search.json.total >= 1);
  for (const entry of search.json.entry) {
    assert.equal(entry.resource.patient.reference, 'Patient/member-alice');
  }

  const read = await request(env.baseUrl, `/fhir/R4/Claim/${aliceClaimId}`, { token: tokens.alice });
  assert.equal(read.status, 200);

  // Someone else's patient: existence-hidden 404 on every surface.
  const otherSearch = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-omar', {
    token: tokens.alice,
  });
  assert.equal(otherSearch.status, 404);
  const otherRead = await request(env.baseUrl, `/fhir/R4/Claim/${omarClaimId}`, { token: tokens.alice });
  assert.equal(otherRead.status, 404);

  // Bare ids and malformed patient parameters.
  const bare = await request(env.baseUrl, '/fhir/R4/Claim?patient=member-omar', { token: tokens.alice });
  assert.equal(bare.status, 404);
  const malformed = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/a/b', { token: tokens.alice });
  assert.equal(malformed.status, 400);
  const missing = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.alice });
  assert.equal(missing.status, 400);
});

test('members can search and read only their own ClaimResponses', async () => {
  const search = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=Patient/member-alice', {
    token: tokens.alice,
  });
  assert.equal(search.status, 200);
  assert.ok(search.json.total >= 1);

  const read = await request(env.baseUrl, `/fhir/R4/ClaimResponse/${aliceResponseId}`, {
    token: tokens.alice,
  });
  assert.equal(read.status, 200);

  const other = await request(env.baseUrl, `/fhir/R4/ClaimResponse/${omarResponseId}`, { token: tokens.alice });
  assert.equal(other.status, 404);
  const otherSearch = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=Patient/member-omar', {
    token: tokens.alice,
  });
  assert.equal(otherSearch.status, 404);
  const missing = await request(env.baseUrl, '/fhir/R4/ClaimResponse', { token: tokens.alice });
  assert.equal(missing.status, 400);
});

test('members can read their own Patient and Coverage records', async () => {
  const patient = await request(env.baseUrl, '/fhir/R4/Patient/member-alice', { token: tokens.alice });
  assert.equal(patient.status, 200);
  assert.equal(patient.json.name[0].family, 'Novak');
  assert.ok(
    patient.json.identifier.some((identifier) => identifier.value === MEMBER_VALUES['member-alice']),
  );

  const coverage = await request(env.baseUrl, '/fhir/R4/Coverage/coverage-member-alice', {
    token: tokens.alice,
  });
  assert.equal(coverage.status, 200);
  assert.equal(coverage.json.status, 'active');
  assert.equal(coverage.json.beneficiary.reference, 'Patient/member-alice');
  assert.deepEqual(coverage.json.payor, [{ reference: 'Organization/org-meridian' }]);

  // Other members' records are 404.
  for (const target of [
    '/fhir/R4/Patient/member-omar',
    '/fhir/R4/Coverage/coverage-member-omar',
  ]) {
    const res = await request(env.baseUrl, target, { token: tokens.alice });
    assert.equal(res.status, 404, target);
  }
  // Coverage ids must follow the documented convention.
  const bogus = await request(env.baseUrl, '/fhir/R4/Coverage/not-a-convention-id', { token: tokens.alice });
  assert.equal(bogus.status, 404);
});

test('members get 403 on provider/payer operations', async () => {
  const operations = [
    ['/fhir/R4/Claim/$submit', 'POST', buildSubmitBundle({ date: SEED_DATES.demoServiceDate })],
    ['/fhir/R4/Claim/$inquiry', 'POST', { resourceType: 'Bundle', type: 'collection', entry: [] }],
    ['/fhir/R4/Subscription', 'POST', { criteria: 'ClaimResponse', endpoint: `${env.baseUrl}/demo/webhook` }],
    ['/fhir/R4/Subscription', 'GET', undefined],
    ['/fhir/R4/PractitionerRole/role-link-foster-riverside', 'GET', undefined],
    ['/fhir/R4/Organization/org-riverside', 'GET', undefined],
    ['/fhir/R4/Practitioner/prov-foster', 'GET', undefined],
  ];
  for (const [target, method, body] of operations) {
    const res = await request(env.baseUrl, target, { token: tokens.alice, method, body });
    assert.equal(res.status, 403, `${method} ${target}`);
    assert.match(res.json.issue[0].diagnostics, /scope/);
  }
});

test('providers see their own office resources only', async () => {
  const role = await request(env.baseUrl, '/fhir/R4/PractitionerRole/role-link-foster-riverside', {
    token: tokens.foster,
  });
  assert.equal(role.status, 200);
  assert.equal(role.json.practitioner.reference, 'Practitioner/prov-foster');
  assert.equal(role.json.organization.reference, 'Organization/org-riverside');
  assert.equal(role.json.active, true);

  // Another provider at the same office: not their link.
  const otherRole = await request(env.baseUrl, '/fhir/R4/PractitionerRole/role-link-foster-riverside', {
    token: tokens.alvarez,
  });
  assert.equal(otherRole.status, 404);

  const bogusRole = await request(env.baseUrl, '/fhir/R4/PractitionerRole/role-nobody', { token: tokens.foster });
  assert.equal(bogusRole.status, 404);

  const org = await request(env.baseUrl, '/fhir/R4/Organization/org-riverside', { token: tokens.foster });
  assert.equal(org.status, 200);
  assert.equal(org.json.name, 'Riverside Family Practice');
  const otherOrg = await request(env.baseUrl, '/fhir/R4/Organization/org-meridian', { token: tokens.foster });
  assert.equal(otherOrg.status, 404);

  const practitioner = await request(env.baseUrl, '/fhir/R4/Practitioner/prov-foster', { token: tokens.foster });
  assert.equal(practitioner.status, 200);
  assert.equal(practitioner.json.identifier[0].value, '1235000001');
  const otherPractitioner = await request(env.baseUrl, '/fhir/R4/Practitioner/prov-alvarez', {
    token: tokens.foster,
  });
  assert.equal(otherPractitioner.status, 404);
});

test('payer reviewers see their own plan family', async () => {
  const org = await request(env.baseUrl, '/fhir/R4/Organization/org-meridian', { token: tokens.meridian });
  assert.equal(org.status, 200);
  const otherOrg = await request(env.baseUrl, '/fhir/R4/Organization/org-riverside', { token: tokens.meridian });
  assert.equal(otherOrg.status, 404);

  // Foster participates in a Meridian plan, so his role/practitioner are visible.
  const role = await request(env.baseUrl, '/fhir/R4/PractitionerRole/role-link-foster-riverside', {
    token: tokens.meridian,
  });
  assert.equal(role.status, 200);
  const practitioner = await request(env.baseUrl, '/fhir/R4/Practitioner/prov-foster', { token: tokens.meridian });
  assert.equal(practitioner.status, 200);

  // Nobody by that name.
  const ghost = await request(env.baseUrl, '/fhir/R4/Practitioner/prov-nobody', { token: tokens.meridian });
  assert.equal(ghost.status, 404);

  // Raman's office participates in a Meridian plan too (Summit PPO).
  const ramanPractitioner = await request(env.baseUrl, '/fhir/R4/Practitioner/prov-raman', {
    token: tokens.meridian,
  });
  assert.equal(ramanPractitioner.status, 200);
});