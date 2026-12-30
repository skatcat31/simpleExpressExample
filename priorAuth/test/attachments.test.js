// Supporting-resource persistence (M3): $submit persists clinical/supporting
// entries as the claim's attachments (state.attachments), canonicalizes
// request-scoped urn:uuid references into durable Type/id forms, and $inquiry
// returns Claim + ClaimResponse + attachments. Identity resources are never
// copied — the store stays the truth. ClaimUpdates do not mutate attachments.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  UUIDS,
  buildInquiryBundle,
  buildSubmitBundle,
  bootApp,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

const CERTIFICATION_TYPE =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-certificationType';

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

  // One claim carrying one attachment of every clinical type, a
  // supportingInfo reference to the Condition, and cross-references between
  // attachments.
  const rich = buildSubmitBundle({ date: '2027-02-15' });
  claimEntry(rich).supportingInfo = [{ sequence: 1, reference: { reference: URNS.condition } }];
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
  const richRes = await submit(rich);
  richClaimId = submitParts(richRes.json).claim.id;
  richSubmitJson = richRes.json;

  // A claim whose attachments carry references that CANNOT be canonicalized:
  // an urn without an entry, a PractitionerRole urn, an unknown-Organization
  // urn, and a Coverage whose beneficiary is not the claim's patient.
  const odd = buildSubmitBundle({ date: '2027-02-16' });
  addEntry(odd, URNS.condition, {
    resourceType: 'Condition',
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'I10' }] },
    subject: { reference: URNS.orphan },
  });
  addEntry(odd, URNS.role, {
    resourceType: 'PractitionerRole',
    id: 'role-test',
    practitioner: { reference: 'Practitioner/prov-foster' },
    organization: { reference: 'Organization/org-riverside' },
  });
  addEntry(odd, URNS.unknownOrg, { resourceType: 'Organization', id: 'org-unknown' });
  // Identity entries without ids: the canonicalizer must skip the store
  // lookup rather than hand an undefined key to the store layer.
  addEntry(odd, URNS.idlessOrg, { resourceType: 'Organization', name: 'Unknown clinic' });
  addEntry(odd, URNS.idlessPractitioner, {
    resourceType: 'Practitioner',
    name: [{ family: 'Nobody', text: 'Nobody' }],
  });
  addEntry(odd, URNS.otherCoverage, {
    resourceType: 'Coverage',
    id: 'coverage-other',
    status: 'active',
    beneficiary: { reference: 'Patient/member-omar' },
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
  oddClaimId = submitParts((await submit(odd)).json).claim.id;
});

after(async () => {
  await env.cleanup();
});

test('$submit persists one attachment per clinical entry; the response echoes only Claim + ClaimResponse', async () => {
  const record = await env.store.get('claims', richClaimId);
  assert.equal(record.state.attachments.length, CLINICAL_TYPES.length);
  assert.deepEqual(
    record.state.attachments.map((attachment) => attachment.resourceType).sort(),
    [...CLINICAL_TYPES].sort(),
  );
  // The submit response itself carries no attachment entries: attachments
  // live server-side and surface through $inquiry.
  const types = richSubmitJson.entry.map((entry) => entry.resource.resourceType);
  assert.deepEqual([...types].sort(), ['Claim', 'ClaimResponse']);
});

test('$inquiry returns Claim + ClaimResponse + attachments, never identity resources', async () => {
  const bundle = await inquire(tokens.foster, richClaimId);
  const types = bundle.entry.map((entry) => entry.resource.resourceType);
  assert.equal(types[0], 'Claim');
  assert.equal(types[1], 'ClaimResponse');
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
  const claim = bundle.entry[0].resource;

  // Generated ids: server-stamped UUIDs on the persisted attachments.
  assert.match(condition.id, /^[0-9a-f-]{36}$/);

  // Identity references resolve to the store record (the store is truth).
  assert.equal(condition.subject.reference, 'Patient/member-alice');

  // Cross-references between attachments share the generated id.
  assert.deepEqual(document.context, [{ reference: `Condition/${condition.id}` }]);

  // The stored Claim's supportingInfo reference is canonicalized too, so the
  // inquiry bundle is self-consistent: Claim -> Condition via the same id.
  assert.equal(claim.supportingInfo[0].reference.reference, `Condition/${condition.id}`);
});

test('client-provided attachment ids are kept (Type/id references stay resolvable)', async () => {
  const bundle = buildSubmitBundle({ date: '2027-02-17' });
  claimEntry(bundle).supportingInfo = [
    { sequence: 1, reference: { reference: 'Condition/my-condition' } },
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
    inquiry.entry[0].resource.supportingInfo[0].reference.reference,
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
  const update = buildSubmitBundle({ claimId: richClaimId, date: '2027-02-15' });
  claimEntry(update).extension = [{ url: CERTIFICATION_TYPE, valueInteger: 3 }];
  addEntry(update, URNS.condition, {
    resourceType: 'Condition',
    code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'Z00.00' }] },
    subject: { reference: UUIDS.patient },
  });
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
  const parts = submitParts((await submit(buildSubmitBundle({ date: '2027-02-18' }))).json);
  const record = await env.store.get('claims', parts.claim.id);
  assert.deepEqual(record.state.attachments, []);
  const bundle = await inquire(tokens.foster, parts.claim.id);
  const types = bundle.entry.map((entry) => entry.resource.resourceType);
  assert.deepEqual(types, ['Claim', 'ClaimResponse']);
});