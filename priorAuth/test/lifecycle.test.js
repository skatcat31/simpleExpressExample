// Full prior-authorization lifecycle (Da Vinci PAS-style), end to end:
// $submit -> pended ClaimResponse -> $review decisions -> ClaimUpdate
// (modify / cancel item / cancel request) -> $inquiry -> subscriptions with
// rest-hook delivery. Plus the validation and error surfaces.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { SEED_DATES, addDays } from '../lib/seed-data.js';
import { EXTENSION_REVIEW_ACTION, EXTENSION_REVIEW_ACTION_CODE } from '../routes/fhir/fhir.service.js';
import {
  buildInquiryBundle,
  buildSubmitBundle,
  bootApp,
  certificationType,
  demoTokens,
  makeItem,
  request,
  submitParts,
} from './helpers.js';

const INFO_CHANGED = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged';
// §spec-69: the cancel marker is a MODIFIER extension.
const INFO_CANCELLED =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/modifierextension-infoCancelled';

let env;
let tokens;
let claim; // alice's first claim (approved, then updated, then cancelled)
let pendedResponse;
let responseId;
let deniedClaim;
let alvarezClaim;
let omarClaim;

function reviewCodeOf(response, sequence) {
  const item = (response.item ?? []).find((candidate) => candidate.itemSequence === sequence);
  const ext = (item?.adjudication ?? [])[0]?.extension?.find(
    (candidate) => candidate.url === EXTENSION_REVIEW_ACTION,
  );
  // §spec-36: the X12 306 code lives in the nested reviewActionCode.
  const codeExt = ext?.extension?.find((child) => child.url === EXTENSION_REVIEW_ACTION_CODE);
  return codeExt?.valueCodeableConcept?.coding?.[0]?.code;
}

// Attach an update extension to every item of a submit bundle.
function withItemExtension(bundle, extension) {
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.item = claimEntry.resource.item.map((item) => ({
    ...item,
    // Append: the profile-required item extensions stay in place.
    extension: [...(item.extension ?? []), extension],
  }));
  return bundle;
}

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);

  // 1. Submit alice's first claim (pended response).
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const parts = submitParts(submitted.json);
  claim = parts.claim;
  pendedResponse = parts.response;
  responseId = parts.response.id;
  assert.equal(claim.use, 'preauthorization');
  assert.equal(reviewCodeOf(parts.response, 1), 'A4');

  // 2. Reviewer approves with a note.
  const approved = await request(env.baseUrl, `/fhir/R4/Claim/${claim.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve', note: 'Approved per medical policy MP-12.' },
  });
  assert.equal(approved.status, 200);
  assert.equal(reviewCodeOf(approved.json, 1), 'A1');
  assert.equal(approved.json.disposition, 'Approved per medical policy MP-12.');
  assert.equal(approved.json.meta.versionId, '2');

  // 3. Alvarez submits a claim from the same office (for $inquiry testing).
  const alvarezSubmitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.alvarez,
    method: 'POST',
    body: buildSubmitBundle({ practitioner: 'prov-alvarez', date: addDays(SEED_DATES.demoServiceDate, 1), code: '70551' }),
  });
  assert.equal(alvarezSubmitted.status, 201);
  alvarezClaim = submitParts(alvarezSubmitted.json).claim;

  // 4. Raman (Summit office) submits Omar's claim (for cross-office 404s).
  const omarSubmitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-omar',
      practitioner: 'prov-raman',
      code: '93458',
      date: SEED_DATES.demoServiceDate,
    }),
  });
  assert.equal(omarSubmitted.status, 201);
  omarClaim = submitParts(omarSubmitted.json).claim;

  // 5. A claim that will be denied (update-after-deny testing).
  const deniedSubmitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 2), code: '29881' }),
  });
  assert.equal(deniedSubmitted.status, 201);
  deniedClaim = submitParts(deniedSubmitted.json).claim;
  const denied = await request(env.baseUrl, `/fhir/R4/Claim/${deniedClaim.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'deny', note: 'Not medically necessary per policy PA-77.' },
  });
  assert.equal(denied.status, 200);
  assert.equal(reviewCodeOf(denied.json, 1), 'A3');
});

after(async () => {
  await env.cleanup();
});

test('$submit returns a collection bundle with a pended ClaimResponse', () => {
  assert.ok(claim.id);
  assert.ok(responseId);
  assert.equal(pendedResponse.resourceType, 'ClaimResponse');
  assert.equal(pendedResponse.use, 'preauthorization');
  assert.equal(pendedResponse.status, 'active');
  assert.equal(pendedResponse.outcome, 'complete'); // processing outcome, not the decision
  assert.equal(pendedResponse.request.reference, `Claim/${claim.id}`);
  assert.equal(pendedResponse.meta.versionId, '1');
  assert.equal(reviewCodeOf(pendedResponse, 1), 'A4');
});

test('members and entitled parties can read the claim and response', async () => {
  for (const token of [tokens.foster, tokens.meridian, tokens.alice]) {
    const res = await request(env.baseUrl, `/fhir/R4/Claim/${claim.id}`, { token });
    assert.equal(res.status, 200);
  }
  const aliceReads = await request(env.baseUrl, `/fhir/R4/ClaimResponse/${responseId}`, {
    token: tokens.alice,
  });
  assert.equal(aliceReads.status, 200);
  // Cross-office and cross-member reads are existence-hidden.
  const crossOffice = await request(env.baseUrl, `/fhir/R4/Claim/${omarClaim.id}`, {
    token: tokens.foster,
  });
  assert.equal(crossOffice.status, 404);
  const crossMember = await request(env.baseUrl, `/fhir/R4/Claim/${omarClaim.id}`, {
    token: tokens.alice,
  });
  assert.equal(crossMember.status, 404);
});

test('ClaimUpdate with infoChanged modifies the item and re-pends it', async () => {
  const bundle = buildSubmitBundle({ claimId: claim.id, date: SEED_DATES.demoServiceDate, code: '93458' });
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  // Change the service code to another product of the same plan.
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.item[0].productOrService.coding[0].code = '70553';

  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 200);
  const { claim: updated, response } = submitParts(res.json);
  assert.equal(updated.id, claim.id);
  assert.equal(updated.item[0].productOrService.coding[0].code, '70553');
  assert.equal(reviewCodeOf(response, 1), 'A4');
  // R4 shape: the re-pended requested item stays adjudication-only — the
  // changed service lives on the stored Claim (asserted above); authorized
  // detail would travel on addItem after a $review modify decision.
  assert.equal(response.item[0].detail, undefined);
});

test('ClaimUpdate with infoCancelled cancels a single item', async () => {
  // Two-item claim: item 2 gets cancelled while item 1 stays reviewable.
  const bundle = buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 3), code: '93458' });
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.item.push(makeItem({ sequence: 2, code: '70551', date: addDays(SEED_DATES.demoServiceDate, 3) }));
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(submitted.status, 201);
  const { claim: twoItem, response } = submitParts(submitted.json);
  assert.equal(response.item.length, 2);

  const cancelBundle = buildSubmitBundle({ claimId: twoItem.id, date: addDays(SEED_DATES.demoServiceDate, 3), code: '93458' });
  const cancelEntry = cancelBundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  const cancelledItem = makeItem({ sequence: 2, code: '70551', date: addDays(SEED_DATES.demoServiceDate, 3) });
  // §spec-70: the cancel marker alone is not the signal — the item must
  // also carry certificationType 3 (as in the IG's update examples).
  cancelledItem.extension = cancelledItem.extension.map((ext) =>
    ext.url.endsWith('extension-certificationType') ? certificationType('3') : ext,
  );
  cancelEntry.resource.item = [
    { ...cancelEntry.resource.item[0] },
    {
      ...cancelledItem,
      // §spec-69: the cancel marker lives on modifierExtension.
      modifierExtension: [{ url: INFO_CANCELLED, valueBoolean: true }],
    },
  ];
  const cancelled = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelBundle,
  });
  assert.equal(cancelled.status, 200);
  const { response: updatedResponse } = submitParts(cancelled.json);
  assert.equal(reviewCodeOf(updatedResponse, 2), 'C');
  assert.equal(reviewCodeOf(updatedResponse, 1), 'A4');

  // Cancelled items cannot be reviewed; the other item can.
  const reviewCancelled = await request(env.baseUrl, `/fhir/R4/Claim/${twoItem.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { items: [{ sequence: 2, decision: 'approve' }] },
  });
  assert.equal(reviewCancelled.status, 400);
  const reviewRemaining = await request(env.baseUrl, `/fhir/R4/Claim/${twoItem.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { items: [{ sequence: 1, decision: 'approve' }] },
  });
  assert.equal(reviewRemaining.status, 200);
  assert.equal(reviewCodeOf(reviewRemaining.json, 1), 'A1');
});

test('ClaimUpdate with certificationType=3 cancels the whole request', async () => {
  const bundle = buildSubmitBundle({ claimId: claim.id, date: SEED_DATES.demoServiceDate, code: '70553' });
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.extension = [certificationType('3')];

  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 200);
  const { response } = submitParts(res.json);
  assert.equal(response.status, 'cancelled');
  assert.equal(reviewCodeOf(response, 1), 'C');

  // Neither review nor further updates are possible.
  const reviewed = await request(env.baseUrl, `/fhir/R4/Claim/${claim.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(reviewed.status, 409);
  const updateBundle = buildSubmitBundle({ claimId: claim.id, date: SEED_DATES.demoServiceDate, code: '70553' });
  withItemExtension(updateBundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const updated = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateBundle,
  });
  assert.equal(updated.status, 409);
});

test('denied requests cannot be updated', async () => {
  const bundle = buildSubmitBundle({ claimId: deniedClaim.id, date: addDays(SEED_DATES.demoServiceDate, 2), code: '29881' });
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 409);
  assert.match(res.json.issue[0].diagnostics, /cannot be updated/i);
});

test('$review validates bodies, sequences, and scopes', async () => {
  // Provider lacks the pa.review scope.
  const wrongScope = await request(env.baseUrl, `/fhir/R4/Claim/${alvarezClaim.id}/$review`, {
    token: tokens.foster,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(wrongScope.status, 403);

  // Missing decision/items.
  const empty = await request(env.baseUrl, `/fhir/R4/Claim/${alvarezClaim.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: {},
  });
  assert.equal(empty.status, 400);

  // Unknown and duplicate sequences.
  const unknown = await request(env.baseUrl, `/fhir/R4/Claim/${alvarezClaim.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { items: [{ sequence: 99, decision: 'approve' }] },
  });
  assert.equal(unknown.status, 400);
  const duplicate = await request(env.baseUrl, `/fhir/R4/Claim/${alvarezClaim.id}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: {
      items: [
        { sequence: 1, decision: 'approve' },
        { sequence: 1, decision: 'deny' },
      ],
    },
  });
  assert.equal(duplicate.status, 400);

  // Unknown claim id is existence-hidden.
  const missing = await request(env.baseUrl, '/fhir/R4/Claim/does-not-exist/$review', {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(missing.status, 404);
});

test('$inquiry returns entitled claims and suppresses the rest', async () => {
  // Foster (Riverside) sees his own and Alvarez's claims.
  const own = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: buildInquiryBundle([claim.id, alvarezClaim.id]),
  });
  assert.equal(own.status, 200);
  assert.equal(own.json.entry.length, 4); // claim + response for each
  assert.ok(
    own.json.entry.every((entry) => entry.resource.resourceType !== 'OperationOutcome'),
  );

  // Raman (Summit) is not entitled to either: everything is suppressed.
  const suppressed = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.raman,
    method: 'POST',
    body: buildInquiryBundle([claim.id, 'unknown-claim-id']),
  });
  assert.equal(suppressed.status, 200);
  const outcomes = suppressed.json.entry.filter(
    (entry) => entry.resource.resourceType === 'OperationOutcome',
  );
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].resource.issue[0].severity, 'warning');
  assert.equal(outcomes[0].resource.issue[0].code, 'suppressed');
  assert.match(outcomes[0].resource.issue[0].diagnostics, /2 referenced claim\(s\) were suppressed/);

  // Members cannot inquire at all.
  const member = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.alice,
    method: 'POST',
    body: buildInquiryBundle([claim.id]),
  });
  assert.equal(member.status, 403);

  // Malformed inquiry bodies.
  for (const body of [
    { resourceType: 'Bundle', type: 'collection', entry: [] },
    { resourceType: 'Bundle', type: 'collection', entry: [{ fullUrl: 'urn:uuid:00000000-0000-4000-8000-000000000000', resource: { resourceType: 'Patient', id: 'x' } }] },
    { resourceType: 'Bundle', type: 'collection', entry: [{ fullUrl: 'urn:uuid:00000000-0000-4000-8000-000000000000', resource: { resourceType: 'Claim' } }] },
  ]) {
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
      token: tokens.foster,
      method: 'POST',
      body,
    });
    assert.equal(res.status, 400);
  }
});

test('subscriptions: profile shape, ownership, and org-identifier delivery', async () => {
  const TOPIC = 'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic';
  const FILTER_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria';
  const CONTENT_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-payload-content';
  // Office organization identifiers (§spec-58 sending system identifiers).
  const RIVERSIDE = '1902000001'; // foster/alvarez's office (org-riverside)
  const SUMMIT = '1902000002'; // raman's office (org-summit)
  const subscriptionBody = (overrides = {}) => ({
    resourceType: 'Subscription',
    status: 'active',
    reason: 'Watch claim responses for my office.',
    criteria: TOPIC,
    _criteria: {
      extension: [{ url: FILTER_URL, valueString: `org-identifier=${RIVERSIDE}` }],
    },
    channel: {
      type: 'rest-hook',
      endpoint: `${env.baseUrl}/demo/webhook`,
      payload: 'application/fhir+json',
      _payload: {
        extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }],
      },
    },
    ...overrides,
  });

  // SSRF guard: only this server's own origin.
  for (const endpoint of [
    'http://evil.example.com/hook',
    'not-a-url',
    'file:///etc/passwd',
  ]) {
    const body = subscriptionBody();
    body.channel.endpoint = endpoint;
    const res = await request(env.baseUrl, '/fhir/R4/Subscription', {
      token: tokens.foster,
      method: 'POST',
      body,
    });
    assert.equal(res.status, 400);
  }

  // Members cannot create subscriptions.
  const member = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.alice,
    method: 'POST',
    body: subscriptionBody(),
  });
  assert.equal(member.status, 403);

  // §spec-56/57/58/59/62 shape enforcement: every violation is a clean 400.
  const rejectionCases = [
    ['legacy mini-language criteria', subscriptionBody({ criteria: 'ClaimResponse.patient=Patient/member-alice' }), /PAS subscription topic/],
    ['wrong topic URI', subscriptionBody({ criteria: 'http://example.org/other-topic' }), /PAS subscription topic/],
    ['missing reason', subscriptionBody({ reason: undefined }), /reason is required/],
    ['blank reason', subscriptionBody({ reason: '   ' }), /reason is required/],
    ['missing filter extension', subscriptionBody({ _criteria: undefined }), /backport-filter-criteria/],
    ['non-org filter', subscriptionBody({ _criteria: { extension: [{ url: FILTER_URL, valueString: 'ClaimResponse.patient=Patient/member-alice' }] } }), /org-identifier/],
    ['foreign org filter', subscriptionBody({ _criteria: { extension: [{ url: FILTER_URL, valueString: `org-identifier=${SUMMIT}` }] } }), /own sending system/],
    ['mixed org filter', subscriptionBody({ _criteria: { extension: [{ url: FILTER_URL, valueString: `org-identifier=${RIVERSIDE},${SUMMIT}` }] } }), /own sending system/],
    ['id-only payload content', subscriptionBody({ channel: { type: 'rest-hook', endpoint: `${env.baseUrl}/demo/webhook`, payload: 'application/fhir+json', _payload: { extension: [{ url: CONTENT_URL, valueCode: 'id-only' }] } } }), /full-resource/],
    ['missing payload content marker', subscriptionBody({ channel: { type: 'rest-hook', endpoint: `${env.baseUrl}/demo/webhook`, payload: 'application/fhir+json' } }), /full-resource/],
    ['websocket channel', subscriptionBody({ channel: { type: 'websocket', endpoint: `${env.baseUrl}/demo/webhook`, payload: 'application/fhir+json', _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] } } }), /rest-hook/],
    ['missing endpoint', subscriptionBody({ channel: { type: 'rest-hook', payload: 'application/fhir+json', _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] } } }), /channel.endpoint/],
    ['server-set status', subscriptionBody({ status: 'error' }), /requested, active, off/],
    ['no resourceType', { ...subscriptionBody(), resourceType: undefined }, /Subscription resource is required/],
    ['overlong reason', subscriptionBody({ reason: 'x'.repeat(1001) }), /1000/],
    ['missing channel', subscriptionBody({ channel: undefined }), /channel is required/],
    ['overlong endpoint', subscriptionBody({ channel: { type: 'rest-hook', endpoint: `${env.baseUrl}/demo/webhook?${'x'.repeat(500)}`, payload: 'application/fhir+json', _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] } } }), /500 characters/],
    ['missing payload MIME', subscriptionBody({ channel: { type: 'rest-hook', endpoint: `${env.baseUrl}/demo/webhook`, _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] } } }), /payload \(MIME type\) is required/],
    ['non-array channel header', subscriptionBody({ channel: { type: 'rest-hook', endpoint: `${env.baseUrl}/demo/webhook`, payload: 'application/fhir+json', header: 'nope', _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] } } }), /array of non-empty strings/],
    ['blank channel header entry', subscriptionBody({ channel: { type: 'rest-hook', endpoint: `${env.baseUrl}/demo/webhook`, payload: 'application/fhir+json', header: [''], _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] } } }), /array of non-empty strings/],
  ];
  for (const [, body, pattern] of rejectionCases) {
    const res = await request(env.baseUrl, '/fhir/R4/Subscription', {
      token: tokens.foster,
      method: 'POST',
      body,
    });
    assert.equal(res.status, 400);
    assert.match(res.json.issue[0].diagnostics, pattern);
  }

  // Two subscriptions: foster's matches riverside claims, raman's matches
  // summit claims (and must stay silent for foster's traffic).
  const matching = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.foster,
    method: 'POST',
    body: subscriptionBody(),
  });
  assert.equal(matching.status, 201);
  assert.equal(
    matching.headers.get('location'),
    `${env.baseUrl}/fhir/R4/Subscription/${matching.json.id}`,
  );
  assert.equal(matching.json.resourceType, 'Subscription');
  assert.equal(matching.json.status, 'active');
  assert.equal(matching.json.criteria, TOPIC);
  assert.equal(matching.json.channel.type, 'rest-hook');
  assert.deepEqual(matching.json._criteria.extension, [
    { url: FILTER_URL, valueString: `org-identifier=${RIVERSIDE}` },
  ]);
  const ramanBody = subscriptionBody();
  ramanBody._criteria.extension[0].valueString = `org-identifier=${SUMMIT}`;
  const ramanSub = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.raman,
    method: 'POST',
    body: ramanBody,
  });
  assert.equal(ramanSub.status, 201);

  // channel.header is stored as sent (§spec-57 permits it) but is never
  // replayed on delivery — a documented deviation: the server must not send
  // client-chosen headers. Created and removed before any claim lands, so
  // it cannot affect the delivery counts below.
  const withHeader = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.foster,
    method: 'POST',
    body: subscriptionBody({
      channel: {
        type: 'rest-hook',
        endpoint: `${env.baseUrl}/demo/webhook`,
        payload: 'application/fhir+json',
        header: ['x-demo: header'],
        _payload: { extension: [{ url: CONTENT_URL, valueCode: 'full-resource' }] },
      },
    }),
  });
  assert.equal(withHeader.status, 201);
  assert.deepEqual(withHeader.json.channel.header, ['x-demo: header']);
  const headerDel = await request(env.baseUrl, `/fhir/R4/Subscription/${withHeader.json.id}`, {
    token: tokens.foster,
    method: 'DELETE',
  });
  assert.equal(headerDel.status, 204);

  // A claim carrying riverside's sender id triggers exactly one delivery —
  // foster's subscription only (§spec-58/60).
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 14), code: '93458', senderId: RIVERSIDE }),
  });
  assert.equal(submitted.status, 201);

  // A claim WITHOUT TransmissionIdentifiers has no sending system and never
  // matches an org-identifier subscription (documented deviation).
  const noSender = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 15), code: '93459' }),
  });
  assert.equal(noSender.status, 201);

  // A claim masquerading as another org's sending system is rejected
  // (§spec-59 spirit: notifications must not route to the wrong org).
  const spoofed = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 16), code: '93458', senderId: SUMMIT }),
  });
  assert.equal(spoofed.status, 400);
  assert.match(spoofed.json.issue[0].diagnostics, /interchangeSenderID/);

  // Poll the (decrypted) audit log for the delivery evidence.
  const auditFile = path.join(process.env.DATA_DIR, 'audit', 'audit.log.jsonl');
  const { decryptString } = await import('../plugins/crypto.js');
  let actions = [];
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const raw = await readFile(auditFile, 'utf8');
    actions = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(decryptString(line)));
    if (actions.some((entry) => entry.action === 'subscription.notify.received')) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const sent = actions.filter((entry) => entry.action === 'subscription.notify.sent');
  const received = actions.filter((entry) => entry.action === 'subscription.notify.received');
  assert.ok(sent.length >= 1, 'expected a notify.sent audit entry');
  assert.ok(sent.every((entry) => entry.outcome === 'success'));
  assert.equal(received.length, 1, 'exactly one webhook delivery expected');
  // The delivery is attributed to the matching subscription only.
  assert.equal(sent[0].resourceId, matching.json.id);

  // Turning the subscription off stops delivery (PUT keeps the id, replaces
  // the resource, and re-runs validation — §spec-55).
  const off = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.foster,
    method: 'PUT',
    body: subscriptionBody({ status: 'off' }),
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.status, 'off');
  assert.equal(off.json.id, matching.json.id);
  const offClaim = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 17), code: '93459', senderId: RIVERSIDE }),
  });
  assert.equal(offClaim.status, 201);
  // Delivery is awaited inside the request and audit writes resolve before
  // the response, so a fresh read of the log is authoritative here.
  const rawAfterOff = await readFile(auditFile, 'utf8');
  const actionsAfterOff = rawAfterOff
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(decryptString(line)));
  const sentAfterOff = actionsAfterOff.filter(
    (entry) => entry.action === 'subscription.notify.sent',
  );
  assert.equal(sentAfterOff.length, sent.length, 'off subscriptions are not delivered to');

  // PUT is creator-only and existence-hiding; it re-validates the body.
  const putByOther = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.alvarez,
    method: 'PUT',
    body: subscriptionBody(),
  });
  assert.equal(putByOther.status, 404);
  const putBad = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.foster,
    method: 'PUT',
    body: subscriptionBody({ criteria: 'ClaimResponse' }),
  });
  assert.equal(putBad.status, 400);
  // Malformed ids are existence-hidden on PUT too (§spec-55 update route).
  const putUnsafeId = await request(env.baseUrl, '/fhir/R4/Subscription/bad%20id', {
    token: tokens.foster,
    method: 'PUT',
    body: subscriptionBody(),
  });
  assert.equal(putUnsafeId.status, 404);
  const stillOff = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.foster,
  });
  assert.equal(stillOff.status, 200);
  assert.equal(stillOff.json.status, 'off', 'a rejected PUT leaves the resource unchanged');

  // The demo webhook only accepts the §spec-61 notification shape.
  const badHook = await request(env.baseUrl, '/demo/webhook', {
    method: 'POST',
    body: { hello: 'world' },
  });
  assert.equal(badHook.status, 400);
  const bareHook = await request(env.baseUrl, '/demo/webhook', {
    method: 'POST',
    body: { resourceType: 'ClaimResponse', id: 'x' },
  });
  assert.equal(bareHook.status, 400);
  const emptyBundleHook = await request(env.baseUrl, '/demo/webhook', {
    method: 'POST',
    body: { resourceType: 'Bundle', type: 'history', entry: [] },
  });
  assert.equal(emptyBundleHook.status, 400);
  const entrylessHook = await request(env.baseUrl, '/demo/webhook', {
    method: 'POST',
    body: {
      resourceType: 'Bundle',
      type: 'history',
      entry: [
        {
          fullUrl: `${env.baseUrl}/Parameters/p`,
          resource: { resourceType: 'Parameters', parameter: [] },
        },
        {
          fullUrl: `${env.baseUrl}/Bundle/b`,
          resource: { resourceType: 'Bundle', type: 'collection' },
        },
      ],
    },
  });
  assert.equal(entrylessHook.status, 400);

  // Ownership: list/read/delete only the caller's own subscriptions.
  const list = await request(env.baseUrl, '/fhir/R4/Subscription', { token: tokens.foster });
  assert.equal(list.status, 200);
  assert.equal(list.json.total, 1);
  const read = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.foster,
  });
  assert.equal(read.status, 200);
  const otherUsers = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.alvarez,
  });
  assert.equal(otherUsers.status, 404);
  const deleted = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.foster,
    method: 'DELETE',
  });
  assert.equal(deleted.status, 204);
  const gone = await request(env.baseUrl, `/fhir/R4/Subscription/${matching.json.id}`, {
    token: tokens.foster,
  });
  assert.equal(gone.status, 404);
  // Cleanup: raman removes their own subscription.
  const ramanDeleted = await request(env.baseUrl, `/fhir/R4/Subscription/${ramanSub.json.id}`, {
    token: tokens.raman,
    method: 'DELETE',
  });
  assert.equal(ramanDeleted.status, 204);
});

test('$submit rejects malformed bundles with OperationOutcome issues', async () => {
  const cases = [
    // (mutator, expected diagnostics fragment)
    [(bundle) => { bundle.type = 'transaction'; }, /type "collection"/],
    [(bundle) => { delete bundle.entry; }, /at least one entry/],
    [(bundle) => { bundle.entry[0].fullUrl = 'http://example.com/x'; }, /urn:uuid/],
    [(bundle) => { bundle.entry.push({ ...bundle.entry[0] }); }, /Duplicate fullUrl/],
    [(bundle) => { bundle.entry[0].resource.resourceType = 'Device'; }, /not allowed/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      claimEntry.resource.use = 'claim';
    }, /preauthorization/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      claimEntry.resource.status = 'cancelled';
    }, /status/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      claimEntry.resource.item = [];
    }, /service line/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      claimEntry.resource.item.push({ ...claimEntry.resource.item[0] });
    }, /Duplicate Claim.item sequence/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      claimEntry.resource.patient.reference = 'Patient/ghost';
    }, /could not be resolved/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      claimEntry.resource.id = 'some-existing-id';
    }, /certificationType=3/],
    [(bundle) => {
      const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
      // conf-14: billablePeriod itself is optional — but when present its
      // bounds must be valid dates.
      claimEntry.resource.billablePeriod = { start: 'not-a-date' };
    }, /billablePeriod/],
  ];
  for (const [mutate, expected] of cases) {
    const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
    mutate(bundle);
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: bundle,
    });
    assert.equal(res.status, 400, expected.toString());
    assert.equal(res.json.resourceType, 'OperationOutcome');
    assert.match(res.json.issue[0].diagnostics, expected);
  }

  // Non-bundle bodies.
  for (const body of [null, 'text', { resourceType: 'Claim' }]) {
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body,
    });
    assert.equal(res.status, 400);
  }
});

test('provider identity must match the claim provider', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ practitioner: 'prov-alvarez', date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(res.status, 403);
  assert.match(res.json.issue[0].diagnostics, /practitioner identity/);
});

test('claims for unknown members or wrong-payer identifiers are rejected', async () => {
  const unknownMember = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  const patientEntry = unknownMember.entry.find((entry) => entry.resource.resourceType === 'Patient');
  patientEntry.resource.identifier = [{ system: 'http://example.org/fhir/member-id', value: 'MB-NOPE' }];
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: unknownMember,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /known member/);

  // Alice has no meridian... wait: alice HAS a meridian slice. Use omar with
  // a cascade insurer instead (omar has no cascade slice).
  const wrongPayer = buildSubmitBundle({
    memberId: 'member-omar',
    memberValue: 'MB-MER-0002',
    payer: 'org-cascade',
    practitioner: 'prov-raman',
    code: '80053',
    date: SEED_DATES.demoServiceDate,
  });
  const payerRes = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: wrongPayer,
  });
  assert.equal(payerRes.status, 400);
  assert.match(payerRes.json.issue[0].diagnostics, /no member identifier for this insurer/);
});