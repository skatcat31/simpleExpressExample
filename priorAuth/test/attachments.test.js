// Supporting-resource persistence (M3): $submit persists clinical/supporting
// entries as the claim's attachments (state.attachments), canonicalizes
// request-scoped urn:uuid references into durable Type/id forms, and echoes
// the full Claim closure in the $submit response (§spec-30/33). $inquiry
// returns ClaimResponse + Claim + attachments. Identity resources are never
// COPIED to the store — the store stays the truth (response echoing is not
// copying). ClaimUpdates do not mutate attachments.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES, addDays } from '../lib/seed-data.js';
import {
  SUPPORTING_INFO_CATEGORY,
  UUIDS,
  buildInquiryBundle,
  buildSubmitBundle,
  bootApp,
  certificationType,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

const CLINICAL_TYPES = [
  'Condition',
  'DocumentReference',
  'QuestionnaireResponse',
  'MedicationRequest',
  'Encounter',
  'Location',
];
const IDENTITY_TYPES = ['Patient', 'Coverage', 'Organization', 'Practitioner', 'PractitionerRole'];

// Entry fullUrls for the fixtures below (urn:uuid form).
const URNS = {
  condition: 'urn:uuid:aaaaaaa1-0000-4000-8000-000000000001',
  document: 'urn:uuid:bbbbbbb2-0000-4000-8000-000000000002',
  questionnaire: 'urn:uuid:ccccccc3-0000-4000-8000-000000000003',
  medication: 'urn:uuid:ddddddd4-0000-4000-8000-000000000004',
  encounter: 'urn:uuid:eeeeeee5-0000-4000-8000-000000000005',
  location: 'urn:uuid:fffffff6-0000-4000-8000-000000000006',
  orphan: 'urn:uuid:deadbeef-0000-4000-8000-000000000007',
  role: 'urn:uuid:12121212-0000-4000-8000-000000000008',
  unknownOrg: 'urn:uuid:34343434-0000-4000-8000-000000000009',
  otherCoverage: 'urn:uuid:56565656-0000-4000-8000-000000000010',
  idlessOrg: 'urn:uuid:78787878-0000-4000-8000-000000000011',
  idlessPractitioner: 'urn:uuid:90909090-0000-4000-8000-000000000012',
};

let env;
let tokens;
let richClaimId;
let richSubmitJson;
let oddClaimId;

function claimEntry(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

function addEntry(bundle, fullUrl, resource) {
  bundle.entry.push({ fullUrl, resource });
}

// Declare an attachment-style entry via Claim.supportingInfo (§spec-20):
// every clinical entry in the bundle must be pointed at by the Claim.
function declareSupportingInfo(bundle, fullUrls) {
  claimEntry(bundle).supportingInfo = fullUrls.map((fullUrl, index) => ({
    sequence: index + 1,
    category: SUPPORTING_INFO_CATEGORY,
    valueReference: { reference: fullUrl },
  }));
}

async function submit(bundle) {
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);
  return res;
}

async function inquire(token, claimId) {
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token,
    method: 'POST',
    body: buildInquiryBundle([claimId]),
  });
  assert.equal(res.status, 200);
  return res.json;
}

function byType(bundle, resourceType) {
  return bundle.entry.filter((entry) => entry.resource.resourceType === resourceType);
}

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);

  // One claim carrying one attachment of every clinical type, supportingInfo
  // declarations for all of them, and cross-references between attachments.
  const rich = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  addEntry(rich, URNS.condition, {
    resourceType: 'Condition',
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'I25.10' }] },
    subject: { reference: UUIDS.patient },
  });
  addEntry(rich, URNS.document, {
    resourceType: 'DocumentReference',
    status: 'current',
    subject: { reference: UUIDS.patient },
    context: [{ reference: URNS.condition }],
  });
  addEntry(rich, URNS.questionnaire, {
    resourceType: 'QuestionnaireResponse',
    status: 'completed',
    subject: { reference: UUIDS.patient },
  });
  addEntry(rich, URNS.medication, {
    resourceType: 'MedicationRequest',
    status: 'active',
    intent: 'order',
    subject: { reference: UUIDS.patient },
  });
  addEntry(rich, URNS.encounter, {
    resourceType: 'Encounter',
    status: 'finished',
    subject: { reference: UUIDS.patient },
  });
  addEntry(rich, URNS.location, {
    resourceType: 'Location',
    status: 'active',
    name: 'Foster Family Medicine',
  });
  declareSupportingInfo(rich, [
    URNS.condition,
    URNS.document,
    URNS.questionnaire,
    URNS.medication,
    URNS.encounter,
    URNS.location,
  ]);
  const richRes = await submit(rich);
  richClaimId = submitParts(richRes.json).claim.id;
  richSubmitJson = richRes.json;

  // A claim whose attachments carry references that CANNOT be canonicalized:
  // an id-less Patient entry, a PractitionerRole naming id-less identity
  // entries, an unknown-Organization urn, and a Coverage whose beneficiary is
  // not the claim's patient. Every reference still resolves WITHIN the bundle
  // (§spec-13) — what fails is the canonicalization step, not the closure.
  const odd = buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 1) });
  addEntry(odd, URNS.orphan, {
    // A Patient entry without id/identifier: references to it resolve in the
    // bundle but can never be canonicalized to a store record.
    resourceType: 'Patient',
    name: [{ family: 'Nobody', text: 'Nobody' }],
  });
  addEntry(odd, URNS.condition, {
    resourceType: 'Condition',
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'I10' }] },
    subject: { reference: URNS.orphan },
  });
  addEntry(odd, URNS.idlessOrg, { resourceType: 'Organization', name: 'Unknown clinic' });
  addEntry(odd, URNS.idlessPractitioner, {
    resourceType: 'Practitioner',
    name: [{ family: 'Nobody', text: 'Nobody' }],
  });
  addEntry(odd, URNS.role, {
    resourceType: 'PractitionerRole',
    id: 'role-test',
    practitioner: { reference: URNS.idlessPractitioner },
    organization: { reference: URNS.idlessOrg },
  });
  addEntry(odd, URNS.unknownOrg, { resourceType: 'Organization', id: 'org-unknown' });
  addEntry(odd, URNS.otherCoverage, {
    resourceType: 'Coverage',
    id: 'coverage-other',
    status: 'active',
    beneficiary: { reference: URNS.orphan },
    payor: [{ reference: 'Organization/org-meridian' }],
  });
  addEntry(odd, URNS.document, {
    resourceType: 'DocumentReference',
    status: 'current',
    context: [{ reference: URNS.role }, { reference: URNS.unknownOrg }],
  });
  addEntry(odd, URNS.encounter, {
    resourceType: 'Encounter',
    status: 'finished',
    subject: { reference: URNS.otherCoverage },
  });
  declareSupportingInfo(odd, [URNS.condition, URNS.document, URNS.encounter]);
  oddClaimId = submitParts((await submit(odd)).json).claim.id;
});

after(async () => {
  await env.cleanup();
});

test('$submit persists one attachment per clinical entry; the response echoes the full Claim closure', async () => {
  const record = await env.store.get('claims', richClaimId);
  assert.equal(record.state.attachments.length, CLINICAL_TYPES.length);
  assert.deepEqual(
    record.state.attachments.map((attachment) => attachment.resourceType).sort(),
    [...CLINICAL_TYPES].sort(),
  );
  // §spec-30/33: the response bundle starts with the ClaimResponse, echoes
  // the stored Claim second, and carries the full reference closure — the
  // attachments and the identity resources the request carried, each under
  // its request fullUrl. (Nothing is COPIED to the store: the store stays
  // the truth; echoing is a response-shape concern.)
  const types = richSubmitJson.entry.map((entry) => entry.resource.resourceType);
  assert.equal(types[0], 'ClaimResponse');
  assert.equal(types[1], 'Claim');
  for (const clinical of CLINICAL_TYPES) {
    assert.equal(types.filter((type) => type === clinical).length, 1, `${clinical} echoed once`);
  }
  for (const identity of ['Patient', 'Coverage', 'Organization', 'Practitioner']) {
    assert.ok(types.includes(identity), `${identity} echoed from the request`);
  }
  // Every echoed resource keeps its request fullUrl (§spec-33).
  const byTypeInResponse = (resourceType) =>
    richSubmitJson.entry.find((entry) => entry.resource.resourceType === resourceType);
  assert.equal(byTypeInResponse('Condition').fullUrl, URNS.condition);
  assert.equal(byTypeInResponse('DocumentReference').fullUrl, URNS.document);
  assert.equal(byTypeInResponse('QuestionnaireResponse').fullUrl, URNS.questionnaire);
  assert.equal(byTypeInResponse('MedicationRequest').fullUrl, URNS.medication);
  assert.equal(byTypeInResponse('Encounter').fullUrl, URNS.encounter);
  assert.equal(byTypeInResponse('Location').fullUrl, URNS.location);
});

test('$inquiry returns ClaimResponse + Claim + attachments, never identity resources', async () => {
  const bundle = await inquire(tokens.foster, richClaimId);
  const types = bundle.entry.map((entry) => entry.resource.resourceType);
  assert.equal(types[0], 'ClaimResponse');
  assert.equal(types[1], 'Claim');
  for (const clinical of CLINICAL_TYPES) {
    assert.equal(byType(bundle, clinical).length, 1, `${clinical} must come back once`);
  }
  for (const identity of IDENTITY_TYPES) {
    assert.equal(byType(bundle, identity).length, 0, `${identity} must never be copied`);
  }
});

test('references are canonicalized: urns become durable Type/id references', async () => {
  const bundle = await inquire(tokens.foster, richClaimId);
  const condition = byType(bundle, 'Condition')[0].resource;
  const document = byType(bundle, 'DocumentReference')[0].resource;
  const claim = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;

  // Generated ids: server-stamped UUIDs on the persisted attachments.
  assert.match(condition.id, /^[0-9a-f-]{36}$/);

  // Identity references resolve to the store record (the store is truth).
  assert.equal(condition.subject.reference, 'Patient/member-alice');

  // Cross-references between attachments share the generated id.
  assert.deepEqual(document.context, [{ reference: `Condition/${condition.id}` }]);

  // The stored Claim's supportingInfo reference is canonicalized too, so the
  // inquiry bundle is self-consistent: Claim -> Condition via the same id.
  assert.equal(claim.supportingInfo[0].valueReference.reference, `Condition/${condition.id}`);
});

test('client-provided attachment ids are kept (Type/id references stay resolvable)', async () => {
  const bundle = buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 2) });
  claimEntry(bundle).supportingInfo = [
    {
      sequence: 1,
      category: SUPPORTING_INFO_CATEGORY,
      valueReference: { reference: 'Condition/my-condition' },
    },
  ];
  addEntry(bundle, URNS.condition, {
    resourceType: 'Condition',
    id: 'my-condition',
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
    subject: { reference: UUIDS.patient },
  });
  const parts = submitParts((await submit(bundle)).json);
  const inquiry = await inquire(tokens.foster, parts.claim.id);
  const condition = byType(inquiry, 'Condition')[0].resource;
  assert.equal(condition.id, 'my-condition');
  assert.equal(
    inquiry.entry.find((entry) => entry.resource.resourceType === 'Claim').resource
      .supportingInfo[0].valueReference.reference,
    'Condition/my-condition',
  );
  // urn-addressable references inside the attachment are canonicalized too.
  assert.equal(condition.subject.reference, 'Patient/member-alice');
});

test('unmappable references are left as-is (documented behavior)', async () => {
  const bundle = await inquire(tokens.foster, oddClaimId);
  const condition = byType(bundle, 'Condition')[0].resource;
  const document = byType(bundle, 'DocumentReference')[0].resource;
  const encounter = byType(bundle, 'Encounter')[0].resource;

  // A urn without a bundle entry cannot be resolved — left untouched.
  assert.equal(condition.subject.reference, URNS.orphan);
  // PractitionerRole and unknown-Organization urns are not canonicalized.
  assert.deepEqual(document.context, [{ reference: URNS.role }, { reference: URNS.unknownOrg }]);
  // A Coverage whose beneficiary is not the claim's patient is left as-is.
  assert.equal(encounter.subject.reference, URNS.otherCoverage);
  // The PractitionerRole entry itself is never persisted.
  assert.equal(byType(bundle, 'PractitionerRole').length, 0);
});

test('the payer reviewer sees the attachments of claims in their payer org', async () => {
  // Members hold only member.read, so $inquiry is exercised here with the
  // payer reviewer (pa.inquire) — the other entitled role.
  const bundle = await inquire(tokens.meridian, richClaimId);
  const condition = byType(bundle, 'Condition')[0].resource;
  assert.match(condition.id, /^[0-9a-f-]{36}$/);
  assert.equal(byType(bundle, 'DocumentReference').length, 1);

  // A provider from another office gets the same suppression as for claims.
  const other = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.raman,
    method: 'POST',
    body: buildInquiryBundle([richClaimId]),
  });
  assert.equal(other.status, 200);
  assert.equal(other.json.entry.length, 1);
  assert.equal(other.json.entry[0].resource.resourceType, 'OperationOutcome');
});

test('ClaimUpdate does not mutate attachments (even when the update bundle carries new clinical entries)', async () => {
  const before = await inquire(tokens.foster, richClaimId);
  const conditionBefore = byType(before, 'Condition')[0].resource;

  // Cancel the request; the update bundle also carries a NEW Condition entry.
  const update = buildSubmitBundle({ claimId: richClaimId, date: SEED_DATES.demoServiceDate });
  claimEntry(update).extension = [certificationType('3')];
  addEntry(update, URNS.condition, {
    resourceType: 'Condition',
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'Z00.00' }] },
    subject: { reference: UUIDS.patient },
  });
  // The new entry must be declared in the bundle (§spec-20) even though the
  // update flow never persists it.
  declareSupportingInfo(update, [URNS.condition]);
  const cancelled = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: update,
  });
  assert.equal(cancelled.status, 200);

  const after = await inquire(tokens.foster, richClaimId);
  const conditionAfter = byType(after, 'Condition')[0].resource;
  // Same single attachment, same id: the update's new Condition was ignored.
  assert.equal(byType(after, 'Condition').length, 1);
  assert.equal(conditionAfter.id, conditionBefore.id);
});

test('GET /Claim/{id} is unchanged: the Claim resource alone, no attachments attached', async () => {
  const res = await request(env.baseUrl, `/fhir/R4/Claim/${richClaimId}`, { token: tokens.foster });
  assert.equal(res.status, 200);
  assert.equal(res.json.resourceType, 'Claim');
  assert.equal(res.json.attachments, undefined);
  assert.equal(res.json.id, richClaimId);
});

test('a claim submitted without supporting entries stores an empty attachment list', async () => {
  const parts = submitParts((await submit(buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 3) }))).json);
  const record = await env.store.get('claims', parts.claim.id);
  assert.deepEqual(record.state.attachments, []);
  const bundle = await inquire(tokens.foster, parts.claim.id);
  const types = bundle.entry.map((entry) => entry.resource.resourceType);
  assert.deepEqual(types, ['ClaimResponse', 'Claim']);
});