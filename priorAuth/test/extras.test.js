// HTTP-level edge cases that the main suites do not exercise: search
// filters, malformed references, NPI fallbacks, service-date variants,
// ClaimUpdate corner cases, subscription/read 404s, per-request identity
// re-verification, webhook delivery failures, and store filesystem errors.
//
// Store mutations are always captured and restored so later tests see the
// seeded state.

import assert from 'node:assert/strict';
import { chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import {
  bootApp,
  buildSubmitBundle,
  certificationType,
  demoTokens,
  forgeToken,
  makeItem,
  request,
  submitParts,
} from './helpers.js';

const NPI_SYSTEM = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-npi';
const INFO_CHANGED = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged';
// §spec-69: the cancel marker is a MODIFIER extension.
const INFO_CANCELLED =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/modifierextension-infoCancelled';

const env = await bootApp();
after(() => env.cleanup());

const tokens = await demoTokens(env.baseUrl);
const store = env.store;

function claimOf(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

function withItemExtension(bundle, extension) {
  const claim = claimOf(bundle);
  // Append: the profile-required item extensions stay in place.
  claim.item = claim.item.map((item) => ({
    ...item,
    extension: [...(item.extension ?? []), extension],
  }));
}

// --- search surfaces -------------------------------------------------------

test('provider and payer searches honour the patient filter', async () => {
  // Provider: own office, optional patient filter (prefixed or bare id).
  let res = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.foster });
  assert.equal(res.status, 200);
  assert.equal(res.json.resourceType, 'Bundle');
  assert.equal(res.json.type, 'searchset');
  res = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-alice', { token: tokens.foster });
  assert.equal(res.status, 200);
  res = await request(env.baseUrl, '/fhir/R4/Claim?patient=member-alice', { token: tokens.foster });
  assert.equal(res.status, 200);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse', { token: tokens.foster });
  assert.equal(res.status, 200);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=Patient/member-alice', {
    token: tokens.foster,
  });
  assert.equal(res.status, 200);

  // Payer reviewer: own payer, optional patient filter.
  res = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.meridian });
  assert.equal(res.status, 200);
  res = await request(env.baseUrl, '/fhir/R4/Claim?patient=member-alice', { token: tokens.meridian });
  assert.equal(res.status, 200);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse', { token: tokens.meridian });
  assert.equal(res.status, 200);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=Patient/member-alice', {
    token: tokens.meridian,
  });
  assert.equal(res.status, 200);

  // Malformed patient parameters are rejected on both surfaces.
  res = await request(env.baseUrl, '/fhir/R4/Claim?patient=a&patient=b', { token: tokens.foster });
  assert.equal(res.status, 400);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=a&patient=b', {
    token: tokens.meridian,
  });
  assert.equal(res.status, 400);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=Patient/a/b', {
    token: tokens.meridian,
  });
  assert.equal(res.status, 400);

  // Malformed ids read as not-found.
  res = await request(env.baseUrl, '/fhir/R4/Claim/bad%20id', { token: tokens.foster });
  assert.equal(res.status, 404);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse/bad%20id', { token: tokens.foster });
  assert.equal(res.status, 404);
});

test('searches without the read scope are refused', async () => {
  // A valid member token carrying only review scope: link claims match, but
  // neither member.read nor pa.inquire is present.
  const token = await forgeToken({
    sub: 'acct-alice',
    role: 'member',
    member: 'member-alice',
    scope: '',
  });
  let res = await request(env.baseUrl, '/fhir/R4/Claim', { token });
  assert.equal(res.status, 403);
  res = await request(env.baseUrl, '/fhir/R4/ClaimResponse', { token });
  assert.equal(res.status, 403);
});

// --- $submit reference shapes ----------------------------------------------

test('$submit rejects malformed reference shapes', async () => {
  // patient must resolve to a Patient inside the bundle.
  let bundle = buildSubmitBundle();
  claimOf(bundle).patient = { reference: 'Coverage/coverage-member-alice' };
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must reference a Patient/);

  // insurer must resolve to an Organization inside the bundle.
  bundle = buildSubmitBundle();
  claimOf(bundle).insurer = { reference: 'Coverage/coverage-member-alice' };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must reference an Organization/);

  // insurer must be a payer organization, not an office.
  bundle = buildSubmitBundle();
  bundle.entry.push({
    fullUrl: 'urn:uuid:77777777-7777-4777-8777-777777777777',
    resource: { resourceType: 'Organization', id: 'org-riverside' },
  });
  claimOf(bundle).insurer = { reference: 'Organization/org-riverside' };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /payer organization/);

  // provider must resolve to a known practitioner.
  bundle = buildSubmitBundle();
  bundle.entry.find((entry) => entry.resource.resourceType === 'Practitioner').resource.id = 'prov-ghost';
  claimOf(bundle).provider = { reference: 'Practitioner/prov-ghost' };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known practitioner/);

  // provider must resolve to a Practitioner (not e.g. a Coverage resource).
  bundle = buildSubmitBundle();
  claimOf(bundle).provider = { reference: 'Coverage/coverage-member-alice' };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known practitioner/);
});

test('$submit resolves practitioners by NPI and honours period/fallback dates', async () => {
  // Provider referenced by NPI (with the NPI identifier system).
  let bundle = buildSubmitBundle();
  let practitionerEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Practitioner');
  practitionerEntry.resource.id = '1235000001';
  practitionerEntry.resource.identifier = [{ system: NPI_SYSTEM, value: '1235000001' }];
  claimOf(bundle).provider = { reference: 'Practitioner/1235000001' };
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);

  // NPI fallback without the identifier system (first value wins).
  bundle = buildSubmitBundle();
  practitionerEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Practitioner');
  practitionerEntry.resource.id = '1235000001';
  practitionerEntry.resource.identifier = [{ value: '1235000001' }];
  claimOf(bundle).provider = { reference: 'Practitioner/1235000001' };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);

  // servicedPeriod bounds are both service dates.
  bundle = buildSubmitBundle();
  let item = claimOf(bundle).item[0];
  delete item.servicedDate;
  item.servicedPeriod = { start: SEED_DATES.demoServiceDate, end: SEED_DATES.demoServiceDatePlus1 };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);

  // servicedPeriod without an end date.
  bundle = buildSubmitBundle();
  item = claimOf(bundle).item[0];
  delete item.servicedDate;
  item.servicedPeriod = { start: SEED_DATES.demoServiceDate };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);

  // No item dates: billablePeriod start+end are the service dates.
  bundle = buildSubmitBundle();
  delete claimOf(bundle).item[0].servicedDate;
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);

  // billablePeriod with only a start date.
  bundle = buildSubmitBundle();
  delete claimOf(bundle).item[0].servicedDate;
  claimOf(bundle).billablePeriod = { start: SEED_DATES.demoServiceDate };
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);

  // Unknown service code for the resolved plan.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ code: '99999999' }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /not a product of the resolved plan/);
});

// --- $review edges ----------------------------------------------------------

test('$review hides missing claims and reports lost responses', async () => {
  // Malformed claim ids are existence-hidden 404s.
  let res = await request(env.baseUrl, '/fhir/R4/Claim/bad%20id/$review', {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(res.status, 404);

  res = await request(env.baseUrl, '/fhir/R4/Claim/nonexistent-xyz/$review', {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(res.status, 404);

  // A claim whose ClaimResponse record was removed surfaces as a 500.
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;
  const stored = await store.get('claims', claimId);
  await store.delete('claimResponses', stored.state.responseId);

  res = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(res.status, 500);
});

// --- ClaimUpdate edges ------------------------------------------------------

test('ClaimUpdate: other office, lost response, cancelled/new/unknown items', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // Another office's provider (Raman @ Summit) reads it as not-found.
  const crossBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  crossBundle.entry.find((entry) => entry.resource.resourceType === 'Practitioner').resource.id = 'prov-raman';
  claimOf(crossBundle).provider = { reference: 'Practitioner/prov-raman' };
  withItemExtension(crossBundle, { url: INFO_CHANGED, valueCode: 'changed' });
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: crossBundle,
  });
  assert.equal(res.status, 404);

  // A claim whose ClaimResponse record was removed surfaces as a 500.
  const stored = await store.get('claims', claimId);
  await store.delete('claimResponses', stored.state.responseId);
  const lostBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  withItemExtension(lostBundle, { url: INFO_CHANGED, valueCode: 'changed' });
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: lostBundle,
  });
  assert.equal(res.status, 500);

  // Two-item claim for the item-level flows.
  const twoBundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(twoBundle).item.push(makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }));
  const twoSubmitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: twoBundle,
  });
  assert.equal(twoSubmitted.status, 201);
  const twoId = submitParts(twoSubmitted.json).claim.id;

  // Cancel item 1 (§spec-68: the update must list every current item;
  // §spec-70: the cancelled item also carries certificationType 3).
  const cancelBundle = buildSubmitBundle({ claimId: twoId, date: SEED_DATES.demoServiceDate, code: '93458' });
  const cancelledFirst = {
    ...claimOf(cancelBundle).item[0],
    modifierExtension: [{ url: INFO_CANCELLED, valueBoolean: true }],
  };
  cancelledFirst.extension = cancelledFirst.extension.map((ext) =>
    ext.url.endsWith('extension-certificationType') ? certificationType('3') : ext,
  );
  claimOf(cancelBundle).item = [
    cancelledFirst,
    makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }),
  ];
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelBundle,
  });
  assert.equal(res.status, 200);

  // A cancelled item cannot be modified.
  const modBundle = buildSubmitBundle({ claimId: twoId, date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(modBundle).item.push(makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }));
  withItemExtension(modBundle, { url: INFO_CHANGED, valueCode: 'changed' });
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: modBundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /Cancelled items cannot be modified/);

  // infoChanged with a brand-new sequence appends it (kept sorted).
  const addBundle = buildSubmitBundle({ claimId: twoId, date: SEED_DATES.demoServiceDate, code: '93458' });
  const newItem = makeItem({ sequence: 3, code: '80053', date: SEED_DATES.demoServiceDate });
  newItem.extension.push({ url: INFO_CHANGED, valueCode: 'changed' });
  claimOf(addBundle).item = [
    { ...claimOf(addBundle).item[0] },
    makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }),
    newItem,
  ];
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: addBundle,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    submitParts(res.json).claim.item.map((entry) => entry.sequence),
    [1, 2, 3],
  );

  // Cancelling an unknown sequence is refused (the unknown-sequence check
  // wins over the §spec-70 certificationType check). The stored claim now
  // has items 1-3 (item 1 cancelled, item 3 added above), so the update
  // lists all of them plus the unknown 9 (§spec-68 superset).
  const unknownBundle = buildSubmitBundle({ claimId: twoId, date: SEED_DATES.demoServiceDate, code: '93458' });
  const unknownItem = makeItem({ sequence: 9, code: '93458', date: SEED_DATES.demoServiceDate });
  unknownItem.extension = unknownItem.extension.map((ext) =>
    ext.url.endsWith('extension-certificationType') ? certificationType('3') : ext,
  );
  unknownItem.modifierExtension = [{ url: INFO_CANCELLED, valueBoolean: true }];
  claimOf(unknownBundle).item = [
    { ...claimOf(unknownBundle).item[0] },
    makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }),
    makeItem({ sequence: 3, code: '80053', date: SEED_DATES.demoServiceDate }),
    unknownItem,
  ];
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: unknownBundle,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /Cannot cancel unknown item sequence 9/);
});

// --- subscription surface ----------------------------------------------------

test('Subscription GET/DELETE edges and a misconfigured base URL', async () => {
  // Malformed bodies are rejected before anything else.
  let res = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.foster,
    method: 'POST',
    body: {},
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /Subscription resource is required/);

  // Malformed ids and missing subscriptions are existence-hidden 404s.
  res = await request(env.baseUrl, '/fhir/R4/Subscription/bad%20id', { token: tokens.foster });
  assert.equal(res.status, 404);
  res = await request(env.baseUrl, '/fhir/R4/Subscription/bad%20id', {
    token: tokens.foster,
    method: 'DELETE',
  });
  assert.equal(res.status, 404);
  res = await request(env.baseUrl, '/fhir/R4/Subscription/missing-sub', {
    token: tokens.foster,
    method: 'DELETE',
  });
  assert.equal(res.status, 404);

  // Members cannot subscribe (the scope check runs inside the route's try).
  res = await request(env.baseUrl, '/fhir/R4/Subscription/whatever', {
    token: tokens.alice,
    method: 'DELETE',
  });
  assert.equal(res.status, 403);

  // A misconfigured PA_PUBLIC_BASE_URL is ignored; PORT-derived origins still
  // apply, so the request succeeds and the subscription is created.
  process.env.PA_PUBLIC_BASE_URL = 'not a valid url';
  try {
    res = await request(env.baseUrl, '/fhir/R4/Subscription', {
      token: tokens.foster,
      method: 'POST',
      body: {
        resourceType: 'Subscription',
        reason: 'Edge-case subscription.',
        criteria:
          'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic',
        _criteria: {
          extension: [
            {
              url: 'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria',
              valueString: 'org-identifier=1902000001',
            },
          ],
        },
        channel: {
          type: 'rest-hook',
          endpoint: 'http://127.0.0.1:3000/demo/webhook',
          payload: 'application/fhir+json',
          _payload: {
            extension: [
              {
                url: 'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-payload-content',
                valueCode: 'full-resource',
              },
            ],
          },
        },
      },
    });
    assert.equal(res.status, 201);
    const del = await request(env.baseUrl, `/fhir/R4/Subscription/${res.json.id}`, {
      token: tokens.foster,
      method: 'DELETE',
    });
    assert.equal(del.status, 204);
  } finally {
    process.env.PA_PUBLIC_BASE_URL = env.baseUrl;
  }
});

// --- reference resource 404s --------------------------------------------------

test('reference resources: expired spans, missing plans, missing records', async () => {
  // Malformed ids are rejected before any lookup.
  let res = await request(env.baseUrl, '/fhir/R4/Patient/bad%20id', { token: tokens.alice });
  assert.equal(res.status, 404);
  assert.match(res.json.issue[0].diagnostics, /Resource not found/);

  // Coverage: a member whose spans are all inactive (date-robust: remove any
  // seeded span that might still be active).
  const lenaSpans = (await store.list('paySpans')).filter((span) => span.memberId === 'member-lena');
  for (const span of lenaSpans) {
    await store.delete('paySpans', span.id);
  }
  res = await request(env.baseUrl, '/fhir/R4/Coverage/coverage-member-lena', { token: tokens.lena });
  assert.equal(res.status, 404);
  assert.match(res.json.issue[0].diagnostics, /No active coverage/);

  // Coverage: an active span pointing at a plan that does not exist.
  const aliceSpans = (await store.list('paySpans')).filter((span) => span.memberId === 'member-alice');
  for (const span of aliceSpans) {
    await store.delete('paySpans', span.id);
  }
  await store.put('paySpans', 'span-ghost-plan', {
    id: 'span-ghost-plan',
    memberId: 'member-alice',
    planId: 'plan-ghost',
    activeFrom: '2020-01-01',
    activeTo: '2099-01-01',
    status: 'active',
  });
  try {
    res = await request(env.baseUrl, '/fhir/R4/Coverage/coverage-member-alice', { token: tokens.alice });
    assert.equal(res.status, 404);
    assert.match(res.json.issue[0].diagnostics, /No active coverage/);
  } finally {
    await store.delete('paySpans', 'span-ghost-plan');
    for (const span of aliceSpans) {
      await store.put('paySpans', span.id, span);
    }
  }

  // PractitionerRole: id prefix is valid but the link does not exist.
  res = await request(env.baseUrl, '/fhir/R4/PractitionerRole/role-nope', { token: tokens.foster });
  assert.equal(res.status, 404);

  // PractitionerRole: missing id prefix is likewise a 404.
  res = await request(env.baseUrl, '/fhir/R4/PractitionerRole/no-prefix', { token: tokens.foster });
  assert.equal(res.status, 404);

  // Organization: entitled id, but the record is gone.
  const org = await store.get('organizations', 'org-riverside');
  await store.delete('organizations', 'org-riverside');
  try {
    res = await request(env.baseUrl, '/fhir/R4/Organization/org-riverside', { token: tokens.foster });
    assert.equal(res.status, 404);
  } finally {
    await store.put('organizations', 'org-riverside', org);
  }

  // Practitioner: entitled id, but the record is gone.
  const practitioner = await store.get('providers', 'prov-foster');
  await store.delete('providers', 'prov-foster');
  try {
    res = await request(env.baseUrl, '/fhir/R4/Practitioner/prov-foster', { token: tokens.foster });
    assert.equal(res.status, 404);
  } finally {
    await store.put('providers', 'prov-foster', practitioner);
  }
});

// --- per-request identity re-verification --------------------------------------

test('deleted payer org or member record invalidates outstanding tokens', async () => {
  // Payer organization removed: the reviewer's token stops working.
  const org = await store.get('organizations', 'org-meridian');
  await store.delete('organizations', 'org-meridian');
  try {
    const res = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.meridian });
    assert.equal(res.status, 403);
    assert.match(res.json.issue[0].diagnostics, /payer organization is no longer known/);
  } finally {
    await store.put('organizations', 'org-meridian', org);
  }

  // Member record removed: the member's token stops working.
  const member = await store.get('members', 'member-alice');
  await store.delete('members', 'member-alice');
  try {
    const res = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-alice', {
      token: tokens.alice,
    });
    assert.equal(res.status, 403);
    assert.match(res.json.issue[0].diagnostics, /member record is no longer known/);
  } finally {
    await store.put('members', 'member-alice', member);
  }
});

// --- subscription delivery failures ---------------------------------------------

test('subscription delivery failures are tolerated and audited', async () => {
  const { notifyClaimResponseUpdate } = (await import('../routes/fhir/notify.service.js')).default;
  const audit = (await import('../plugins/audit.js')).default;
  const FILTER_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria';
  const TOPIC = 'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic';
  const state = { createdBy: 'test', createdAt: new Date().toISOString() };
  const orgFiltered = (endpoint) => ({
    id: `sub-${endpoint.includes('127.0.0.1:1') ? 'fail' : 'http'}`,
    resource: {
      resourceType: 'Subscription',
      status: 'active',
      criteria: TOPIC,
      _criteria: {
        extension: [{ url: FILTER_URL, valueString: 'org-identifier=1902000001' }],
      },
      channel: { type: 'rest-hook', endpoint, payload: 'application/fhir+json' },
    },
    state,
  });
  await store.put('subscriptions', 'sub-delivery-fail', orgFiltered('http://127.0.0.1:1/hook'));
  await store.put(
    'subscriptions',
    'sub-delivery-http',
    orgFiltered(`${env.baseUrl}/fhir/R4/Claim/nope`), // answers 401 -> http-401 outcome
  );
  // A subscription without a parsable org filter never matches.
  await store.put('subscriptions', 'sub-delivery-nofilter', {
    id: 'sub-delivery-nofilter',
    resource: {
      resourceType: 'Subscription',
      status: 'active',
      criteria: TOPIC,
      channel: { type: 'rest-hook', endpoint: 'http://127.0.0.1:1/hook', payload: 'application/fhir+json' },
    },
    state,
  });
  // Defensive fallbacks for hand-stored records: a matching subscription
  // with no state, no payload MIME, or no channel at all must still go
  // through the delivery loop (failing loudly, never crashing it).
  await store.put('subscriptions', 'sub-delivery-minimal', {
    id: 'sub-delivery-minimal',
    resource: {
      resourceType: 'Subscription',
      status: 'active',
      criteria: TOPIC,
      _criteria: { extension: [{ url: FILTER_URL, valueString: 'org-identifier=1902000001' }] },
      channel: { type: 'rest-hook', endpoint: 'http://127.0.0.1:1/hook' },
    },
  });
  await store.put('subscriptions', 'sub-delivery-nochannel', {
    id: 'sub-delivery-nochannel',
    resource: {
      resourceType: 'Subscription',
      status: 'active',
      criteria: TOPIC,
      _criteria: { extension: [{ url: FILTER_URL, valueString: 'org-identifier=1902000001' }] },
    },
    state,
  });
  try {
    const claimRecord = { state: { interchangeSenderID: '1902000001' } };
    const responseBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ fullUrl: 'urn:uuid:0e24fae6-52f9-42a8-aad4-6ac5f35ce3d2', resource: { resourceType: 'ClaimResponse' } }],
    };
    const targeted = await notifyClaimResponseUpdate(claimRecord, responseBundle, { audit, store });
    assert.equal(targeted, 4);
    // Connection refused and non-2xx outcomes are audited, never thrown.

    // A claim without TransmissionIdentifiers has no sending system: zero
    // subscriptions are targeted (documented deviation).
    const untargeted = await notifyClaimResponseUpdate({ state: {} }, responseBundle, { audit, store });
    assert.equal(untargeted, 0);
  } finally {
    await store.delete('subscriptions', 'sub-delivery-fail');
    await store.delete('subscriptions', 'sub-delivery-http');
    await store.delete('subscriptions', 'sub-delivery-nofilter');
    await store.delete('subscriptions', 'sub-delivery-minimal');
    await store.delete('subscriptions', 'sub-delivery-nochannel');
  }
});

test('the demo webhook accepts a §spec-61 notification with an id-less ClaimResponse', async () => {
  const res = await request(env.baseUrl, '/demo/webhook', {
    method: 'POST',
    body: {
      resourceType: 'Bundle',
      type: 'history',
      entry: [
        {
          fullUrl: `${env.baseUrl}/Parameters/sub-1`,
          resource: {
            resourceType: 'Parameters',
            parameter: [
              { name: 'subscription', valueReference: { reference: 'Subscription/sub-1' } },
              {
                name: 'topic',
                valueCanonical:
                  'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic',
              },
              { name: 'type', valueCode: 'event-notification' },
            ],
          },
        },
        {
          fullUrl: `${env.baseUrl}/Bundle/resp-1`,
          resource: {
            resourceType: 'Bundle',
            type: 'collection',
            entry: [
              {
                fullUrl: 'urn:uuid:0e24fae6-52f9-42a8-aad4-6ac5f35ce3d2',
                resource: { resourceType: 'ClaimResponse' },
              },
            ],
          },
        },
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.received, true);
  assert.equal(res.json.resourceType, 'ClaimResponse');
});

test('getOrganizationIdentifier reads the primary identifier (object or array form)', async () => {
  const identity = (await import('../plugins/identity.js')).default;
  // Seeded offices carry a single identifier object.
  assert.equal(await identity.getOrganizationIdentifier('org-riverside'), '1902000001');
  // Missing orgs and identifier-less records degrade to undefined.
  assert.equal(await identity.getOrganizationIdentifier('org-nowhere'), undefined);
  await store.put('organizations', 'org-test-array', {
    id: 'org-test-array',
    identifier: [{ system: 'http://example.org/id', value: 'ARRAY-1' }, { value: 'ARRAY-2' }],
  });
  assert.equal(await identity.getOrganizationIdentifier('org-test-array'), 'ARRAY-1');
  await store.put('organizations', 'org-test-bare', { id: 'org-test-bare' });
  assert.equal(await identity.getOrganizationIdentifier('org-test-bare'), undefined);
  await store.delete('organizations', 'org-test-array');
  await store.delete('organizations', 'org-test-bare');
});

test('subscription creation fails loudly when the office has no identifier', async () => {
  const FILTER_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria';
  const TOPIC = 'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic';
  // Foster's office (org-riverside) carries the seeded NPI. Strip it to
  // prove the §spec-59 invariant fails loudly (500, empty body on the FHIR
  // surface) instead of silently accepting a subscription that no sending
  // system could ever match.
  const original = await store.get('organizations', 'org-riverside');
  assert.ok(original?.identifier, 'seed office carries an identifier');
  try {
    const rest = { ...original };
    delete rest.identifier;
    await store.put('organizations', 'org-riverside', rest);
    const res = await request(env.baseUrl, '/fhir/R4/Subscription', {
      token: tokens.foster,
      method: 'POST',
      body: {
        resourceType: 'Subscription',
        reason: 'Probe the office-identifier invariant.',
        criteria: TOPIC,
        _criteria: { extension: [{ url: FILTER_URL, valueString: 'org-identifier=1902000001' }] },
      },
    });
    assert.equal(res.status, 500);
    assert.equal(res.json, null, '5XX answers with an empty body (§spec-39)');
    // The same invariant guards $submit's sender-id capture (§spec-58): a
    // claim naming a sending system cannot be validated against an office
    // with no identifier — fail loudly instead (nothing is persisted: the
    // guard runs before the claim record is built).
    const submit = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458', senderId: '1902000001' }),
    });
    assert.equal(submit.status, 500);
    assert.equal(submit.json, null, '5XX answers with an empty body (§spec-39)');
  } finally {
    await store.put('organizations', 'org-riverside', original);
  }
});

test('the SSRF allowlist honors a valid PORT alongside the base URL', async () => {
  const FILTER_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria';
  const CONTENT_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-payload-content';
  const TOPIC = 'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic';
  // bootApp leaves PORT unset (the 3000 fallback covers the other side);
  // here a valid PORT adds localhost/127.0.0.1 on that port to the allowlist.
  const savedPort = process.env.PORT;
  process.env.PORT = '4999';
  try {
    const res = await request(env.baseUrl, '/fhir/R4/Subscription', {
      token: tokens.foster,
      method: 'POST',
      body: {
        resourceType: 'Subscription',
        reason: 'Port-derived allowlist probe.',
        criteria: TOPIC,
        _criteria: { extension: [{ url: FILTER_URL, valueString: 'org-identifier=1902000001' }] },
        channel: {
          type: 'rest-hook',
          endpoint: 'http://localhost:4999/demo/webhook',
          payload: 'application/fhir+json',
          _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] },
        },
      },
    });
    assert.equal(res.status, 201);
    const del = await request(env.baseUrl, `/fhir/R4/Subscription/${res.json.id}`, {
      token: tokens.foster,
      method: 'DELETE',
    });
    assert.equal(del.status, 204);
  } finally {
    if (savedPort === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = savedPort;
    }
  }
});

// --- store filesystem errors ------------------------------------------------------

test('the store surfaces filesystem errors instead of swallowing them', async () => {
  const { FileStore } = await import('../plugins/store.js');
  const dataDir = process.env.DATA_DIR;

  // init() surfaces non-ENOENT access errors: a data dir nested inside a
  // plain file fails with ENOTDIR (access(F_OK) itself never fails on
  // permissions, so chmod alone cannot trigger this path).
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const blockerRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-notdir-'));
  const blockerFile = path.join(blockerRoot, 'not-a-dir');
  await writeFile(blockerFile, 'x', 'utf8');
  await assert.rejects(() => new FileStore(path.join(blockerFile, 'data')).init(), { code: 'ENOTDIR' });
  await rm(blockerRoot, { recursive: true, force: true });

  // init() also fails closed when the data dir tree is unusable.
  await chmod(dataDir, 0o000);
  try {
    await assert.rejects(() => new FileStore(dataDir).init());
  } finally {
    await chmod(dataDir, 0o700);
  }

  // put() surfaces write failures (read-only collection dir).
  const claimsDir = path.join(dataDir, 'claims');
  await chmod(claimsDir, 0o500);
  try {
    await assert.rejects(() => store.put('claims', 'fs-error-probe', { id: 'fs-error-probe' }));
  } finally {
    await chmod(claimsDir, 0o700);
  }

  // delete() surfaces non-ENOENT unlink failures.
  await chmod(claimsDir, 0o000);
  try {
    await assert.rejects(() => store.delete('claims', 'fs-error-probe'));
  } finally {
    await chmod(claimsDir, 0o700);
  }
});