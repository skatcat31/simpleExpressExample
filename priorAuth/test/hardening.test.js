// M7 hardening — the user-behavior and data-integrity invariants the earlier
// milestone suites don't pin:
//
//   - data integrity: listing a cancelled item in an update never resurrects
//     it; resubmitting the same bundle creates a distinct request (no silent
//     dedup); a cancelled claim refuses FAM attachments end to end;
//   - isolation on the newer surfaces: a payer can never review a claim bound
//     to another payer (existence-hidden 404), members cannot touch
//     subscriptions on ANY interaction, and reads fail closed when the member
//     record is gone;
//   - reachable validation gaps: duplicated/non-string search params, the
//     ClaimResponse patient-param traversal guard, and the 64kb body limit
//     exercised on the newer surfaces ($review, $submit-attachment,
//     Subscription).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import { EXTENSION_REVIEW_ACTION, EXTENSION_REVIEW_ACTION_CODE } from '../routes/fhir/fhir.service.js';
import { LOINC_SYSTEM } from '../routes/fhir/fam.service.js';
import {
  PAS_EXT,
  buildInquiryBundle,
  buildSubmitBundle,
  bootApp,
  certificationType,
  demoTokens,
  makeItem,
  request,
  submitParts,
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

function claimOf(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

async function submitClaim(options = {}) {
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458', ...options }),
  });
  assert.equal(res.status, 201);
  return submitParts(res.json).claim.id;
}

function review(claimId, body, token = tokens.meridian) {
  return request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token,
    method: 'POST',
    body,
  });
}

// Reads the X12 306 code out of the nested reviewAction extension (§spec-36).
function reviewCodeOf(response, sequence) {
  const item = (response.item ?? []).find((candidate) => candidate.itemSequence === sequence);
  const ext = (item?.adjudication ?? [])[0]?.extension?.find(
    (candidate) => candidate.url === EXTENSION_REVIEW_ACTION,
  );
  const codeExt = ext?.extension?.find((child) => child.url === EXTENSION_REVIEW_ACTION_CODE);
  return codeExt?.valueCodeableConcept?.coding?.[0]?.code;
}

async function tasksForClaim(claimId, token = tokens.foster) {
  const res = await request(env.baseUrl, '/fhir/R4/Task', { token });
  assert.equal(res.status, 200);
  return res.json.entry
    .map((entry) => entry.resource)
    .filter((task) => task.reasonReference?.reference === `Claim/${claimId}`);
}

function pendedWithAttachmentRequest(sequence = 1, loincCode = '11526-1') {
  return {
    items: [{ sequence, decision: 'pended', attachmentRequests: [{ code: loincCode }] }],
  };
}

const docRef = (loincCode, extra = {}) => ({
  resourceType: 'DocumentReference',
  status: 'current',
  type: { coding: [{ system: LOINC_SYSTEM, code: loincCode }] },
  ...extra,
});

// A valid PAS-profile Subscription body (org filter on the submitting
// office's identifier, full-resource payload content).
function subscriptionBody(overrides = {}) {
  return {
    resourceType: 'Subscription',
    status: 'active',
    reason: 'Hardening test: Riverside delivery.',
    criteria: 'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic',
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
      endpoint: `${env.baseUrl}/demo/webhook`,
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
    ...overrides,
  };
}

// --- data integrity --------------------------------------------------------

test('data integrity: listing a cancelled item in an update does not resurrect it', async () => {
  // Two-item claim.
  const twoBundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(twoBundle).item.push(makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }));
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: twoBundle,
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // Cancel item 1 (§spec-68 superset + §spec-70 certificationType 3).
  const cancelBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  const cancelledFirst = {
    ...claimOf(cancelBundle).item[0],
    modifierExtension: [{ url: PAS_EXT.INFO_CANCELLED, valueBoolean: true }],
  };
  cancelledFirst.extension = cancelledFirst.extension.map((ext) =>
    ext.url.endsWith('extension-certificationType') ? certificationType('3') : ext,
  );
  claimOf(cancelBundle).item = [
    cancelledFirst,
    makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }),
  ];
  const cancelled = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelBundle,
  });
  assert.equal(cancelled.status, 200);
  assert.equal(reviewCodeOf(submitParts(cancelled.json).response, 1), 'C');

  // A later update with a legitimate signal on item 2 must leave item 1
  // exactly as it was: still cancelled. The handler only ever writes items
  // carrying an update marker, and the cancelled-sequence guard blocks any
  // attempt to modify item 1 — so there is no path back.
  const modifyBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(modifyBundle).item = [
    makeItem({ sequence: 1, code: '93458', date: SEED_DATES.demoServiceDate }),
    makeItem({
      sequence: 2,
      code: '70551',
      date: SEED_DATES.demoServiceDate,
      extensions: [{ url: PAS_EXT.INFO_CHANGED, valueCode: 'changed' }],
    }),
  ];
  const modified = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: modifyBundle,
  });
  assert.equal(modified.status, 200);

  // The update really happened (item 2 pended again) ...
  assert.equal(reviewCodeOf(submitParts(modified.json).response, 2), 'A4');
  // ... and nothing resurrected: item 1 is still cancelled in the stored
  // state, in the stored ClaimResponse, and on the inquiry surface.
  const record = await env.store.get('claims', claimId);
  assert.ok(record.state.cancelledItems.includes(1));
  const storedResponse = await env.store.get('claimResponses', record.state.responseId);
  assert.equal(reviewCodeOf(storedResponse.resource, 1), 'C');

  const inquiry = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: buildInquiryBundle([claimId]),
  });
  assert.equal(inquiry.status, 200);
  const inquiredResponse = inquiry.json.entry
    .map((entry) => entry.resource)
    .find((resource) => resource.resourceType === 'ClaimResponse');
  assert.equal(reviewCodeOf(inquiredResponse, 1), 'C');
});

test('data integrity: resubmitting the same bundle creates a distinct request', async () => {
  // The TRN is client-generated; the server does not dedup submissions.
  // Resubmission is a NEW request (a legitimate user behavior: the first
  // submission may have been abandoned), never a 409 and never a silent
  // merge into the earlier claim.
  const bundle = buildSubmitBundle({
    date: SEED_DATES.demoServiceDate,
    code: '93458',
    trn: 'TRN-HARDENING-DUP',
  });
  const first = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(first.status, 201);
  const second = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(second.status, 201);

  const firstId = submitParts(first.json).claim.id;
  const secondId = submitParts(second.json).claim.id;
  assert.notEqual(firstId, secondId);

  // Both exist independently, each carrying the same TRN.
  for (const id of [firstId, secondId]) {
    const read = await request(env.baseUrl, `/fhir/R4/Claim/${id}`, { token: tokens.foster });
    assert.equal(read.status, 200);
    assert.equal(read.json.identifier[0].value, 'TRN-HARDENING-DUP');
  }
});

test('data integrity: a cancelled claim refuses FAM attachments end to end', async () => {
  const claimId = await submitClaim({ code: '93458' });

  // Pend with a LOINC attachment request → one Task exists.
  const pended = await review(claimId, pendedWithAttachmentRequest());
  assert.equal(pended.status, 200);
  const [task] = await tasksForClaim(claimId);
  assert.ok(task, 'the pended request must have created a task');

  // Whole-claim cancel via ClaimUpdate (claim-level certificationType 3,
  // §spec-67: no items needed).
  const cancelBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(cancelBundle).extension = [certificationType('3')];
  const cancelled = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelBundle,
  });
  assert.equal(cancelled.status, 200);

  // The task still exists, but the claim is cancelled: no attachments land.
  const attach = await request(env.baseUrl, `/fhir/R4/Task/${task.id}/$submit-attachment`, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(attach.status, 409);
});

// --- isolation on the newer surfaces ---------------------------------------

test('isolation: a payer cannot review a claim bound to another payer', async () => {
  const claimId = await submitClaim({ code: '93458' });

  // Re-bind the stored claim to the second seeded payer (org-cascade). The
  // store mutation is the same technique identity-links.test.js uses to
  // prove per-request re-verification.
  const record = await env.store.get('claims', claimId);
  record.state.payerOrgId = 'org-cascade';
  await env.store.put('claims', claimId, record);

  const res = await review(claimId, { decision: 'approve' });
  assert.equal(res.status, 404, 'a claim bound to another payer reads as not found');
  assert.match(res.json.issue[0].diagnostics, /Claim not found/);
});

test('isolation: members cannot touch subscriptions on any interaction', async () => {
  const created = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.foster,
    method: 'POST',
    body: subscriptionBody(),
  });
  assert.equal(created.status, 201);
  const id = created.json.id;

  // The scope check precedes every existence check: a member gets 403 on
  // list, read, update, and delete alike — even for "their" (nonexistent)
  // id, and even before any resource is looked up.
  const attempts = [
    ['GET', '/fhir/R4/Subscription', undefined],
    ['GET', `/fhir/R4/Subscription/${id}`, undefined],
    ['PUT', `/fhir/R4/Subscription/${id}`, subscriptionBody()],
    ['DELETE', `/fhir/R4/Subscription/${id}`, undefined],
  ];
  for (const [method, target, body] of attempts) {
    const res = await request(env.baseUrl, target, {
      token: tokens.alice,
      method,
      ...(body === undefined ? {} : { body }),
    });
    assert.equal(res.status, 403, `${method} ${target} must be scope-denied`);
  }
});

test('isolation: reads fail closed when the member record is gone', async () => {
  // A token is only as good as the records behind it. The auth middleware
  // re-verifies the member link on EVERY request, so a deleted member
  // record invalidates the outstanding token immediately — fail-closed 403
  // (audited as denied-member-missing), before any route runs. Restoring
  // the record makes the token work again without re-issue.
  const member = await env.store.get('members', 'member-alice');
  assert.ok(member, 'seed must carry member-alice');
  await env.store.delete('members', 'member-alice');
  try {
    const patient = await request(env.baseUrl, '/fhir/R4/Patient/member-alice', {
      token: tokens.alice,
    });
    assert.equal(patient.status, 403);
    assert.match(patient.json.issue[0].diagnostics, /member record is no longer known/);
    const coverage = await request(env.baseUrl, '/fhir/R4/Coverage/coverage-member-alice', {
      token: tokens.alice,
    });
    assert.equal(coverage.status, 403);
    const search = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-alice', {
      token: tokens.alice,
    });
    assert.equal(search.status, 403);
  } finally {
    await env.store.put('members', 'member-alice', member);
  }
  // Restored: the outstanding token works again.
  const restored = await request(env.baseUrl, '/fhir/R4/Patient/member-alice', {
    token: tokens.alice,
  });
  assert.equal(restored.status, 200);
});

// --- reachable validation gaps ---------------------------------------------

test('search params: duplicated and non-string values are clean 400s', async () => {
  // Duplicated params arrive as arrays; every parser rejects them with a
  // single-string diagnostic instead of misbehaving. (Bracket-style keys
  // like `insurer[]` are unknown parameter names under the app's query
  // parser and are ignored, like any other unknown parameter.)
  let res = await request(env.baseUrl, '/fhir/R4/Claim?_count=5&_count=10', {
    token: tokens.foster,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /_count must be a single string value/);

  res = await request(env.baseUrl, '/fhir/R4/Claim?created=2027-01-01&created=2027-01-02', {
    token: tokens.foster,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /created must be a single string value/);

  res = await request(env.baseUrl, '/fhir/R4/Claim?insurer=org-meridian&insurer=org-cascade', {
    token: tokens.foster,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /insurer must be a single string value/);
});

test('the ClaimResponse patient param rejects traversal ids', async () => {
  // The Claim surface pins this (authorization.test.js); the ClaimResponse
  // route carries its own copy of the guard and must behave identically.
  const res = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=..', {
    token: tokens.alice,
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /valid FHIR id/);
});

test('a modify decision without approvedUnits still authorizes the item', async () => {
  // §spec-36: partial-quantity approval IS the modify case, but the
  // quantity itself is optional — a payer may modify without pinning a
  // count. The response must still carry the A6 item plus the addItem
  // authorization, just without a quantity.
  const claimId = await submitClaim({ code: '93458' });
  const res = await review(claimId, {
    items: [{ sequence: 1, decision: 'modify' }],
  });
  assert.equal(res.status, 200);
  assert.equal(reviewCodeOf(res.json, 1), 'A6');
  const addItem = (res.json.addItem ?? [])[0];
  assert.ok(addItem, 'the authorized detail comes back as an addItem (§spec-37)');
  assert.deepEqual(addItem.itemSequence, [1]);
  assert.equal(addItem.quantity, undefined, 'no quantity was requested');
  assert.ok(addItem.productOrService, 'the authorized service echoes the request');
});

test('body limit: the 64kb cap applies to $review, $submit-attachment, and Subscription', async () => {
  const big = 'x'.repeat(100 * 1024);

  // $review.
  const claimId = await submitClaim({ code: '93458' });
  let res = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve', note: big },
  });
  assert.equal(res.status, 413);
  assert.equal(res.json.resourceType, 'OperationOutcome');

  // Task/$submit-attachment (needs a live task first).
  const pended = await review(claimId, pendedWithAttachmentRequest());
  assert.equal(pended.status, 200);
  const [task] = await tasksForClaim(claimId);
  assert.ok(task);
  res = await request(env.baseUrl, `/fhir/R4/Task/${task.id}/$submit-attachment`, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('11526-1', { description: big }),
  });
  assert.equal(res.status, 413);
  assert.equal(res.json.resourceType, 'OperationOutcome');

  // Subscription POST.
  res = await request(env.baseUrl, '/fhir/R4/Subscription', {
    token: tokens.foster,
    method: 'POST',
    body: subscriptionBody({ reason: big }),
  });
  assert.equal(res.status, 413);
  assert.equal(res.json.resourceType, 'OperationOutcome');
});