// ClaimUpdate targeting (M4): besides the Claim.id form, the IG's
// Claim.related form — a related entry names the target claim via Claim/{id}
// or a urn:uuid within the bundle. Both forms present must agree;
// conflicting/multiple related targets are rejected; non-Claim related
// references are accepted and ignored; relationship codes are permissive.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES, addDays } from '../lib/seed-data.js';
import {
  UUIDS,
  buildSubmitBundle,
  bootApp,
  certificationType,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

const INFO_CHANGED =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged';

function claimEntry(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

function withItemExtension(bundle, extension) {
  claimEntry(bundle).item.forEach((item) => {
    item.extension = [...(item.extension ?? []), extension];
  });
  return bundle;
}

// The IG's ClaimUpdate shape (§spec-65): the target Claim is INCLUDED in the
// bundle alongside the update. The echoed copy is a minimal identity stub —
// the stored copy is the authoritative, already-validated resource (a
// documented example simplification).
function withTargetEcho(bundle, targetId, fullUrl = UUIDS.target) {
  bundle.entry.push({
    fullUrl,
    resource: { resourceType: 'Claim', id: targetId },
  });
  return bundle;
}

// A related-form update bundle: the payload Claim carries no id; the target
// is named through Claim.related (and echoed as a second Claim entry). The
// item is changed to another product of the same plan (70553) and marked
// infoChanged.
function relatedUpdateBundle(options = {}) {
  const { targetId, relationship = true } = options;
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  const claim = claimEntry(bundle);
  const entry = { claim: { reference: `Claim/${targetId}` } };
  if (relationship) {
    entry.relationship = [
      {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/ex-relatedclaim-types',
            code: 'not-validated-here',
          },
        ],
      },
    ];
  }
  claim.related = [entry];
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  claim.item[0].productOrService.coding[0].code = '70553';
  withTargetEcho(bundle, targetId);
  return bundle;
}

let env;
let tokens;
let claimId; // alice's claim, owned by foster's office
let otherOfficeClaimId; // omar's claim, submitted by raman (summit office)

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);

  claimId = submitParts(
    (
      await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
        token: tokens.foster,
        method: 'POST',
        body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' }),
      })
    ).json,
  ).claim.id;

  otherOfficeClaimId = submitParts(
    (
      await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
        token: tokens.raman,
        method: 'POST',
        body: buildSubmitBundle({
          memberId: 'member-omar',
          practitioner: 'prov-raman',
          code: '93458',
          date: addDays(SEED_DATES.demoServiceDate, 1),
        }),
      })
    ).json,
  ).claim.id;
});

after(async () => {
  await env.cleanup();
});

function submitUpdate(bundle, token = tokens.foster) {
  return request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token,
    method: 'POST',
    body: bundle,
  });
}

test('related form: Claim/{id} targets the stored claim (relationship codes permissive)', async () => {
  const res = await submitUpdate(relatedUpdateBundle({ targetId: claimId }));
  assert.equal(res.status, 200);
  const { claim: updated, response } = submitParts(res.json);
  assert.equal(updated.id, claimId);
  assert.equal(updated.item[0].productOrService.coding[0].code, '70553');
  // The changed item re-pends exactly as in the Claim.id form (§spec-36:
  // the X12 306 code lives in the nested reviewAction extension).
  const review = response.item[0].adjudication[0].extension[0];
  assert.equal(
    review.url,
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-reviewAction',
  );
  const codeExt = review.extension.find(
    (child) =>
      child.url ===
      'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-reviewActionCode',
  );
  assert.equal(codeExt.valueCodeableConcept.coding[0].code, 'A4');
});

test('related form: a urn:uuid naming the bundle Claim entry agrees with Claim.id', async () => {
  const bundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = [{ claim: { reference: UUIDS.claim } }];
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  claimEntry(bundle).item[0].productOrService.coding[0].code = '70553';
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 200);
  assert.equal(submitParts(res.json).claim.id, claimId);
});

test('related form: a urn:uuid whose Claim entry carries no id is rejected', async () => {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = [{ claim: { reference: UUIDS.claim } }];
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /valid id/);
});

test('related form: a urn:uuid resolving to a non-Claim entry is rejected', async () => {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = [{ claim: { reference: UUIDS.coverage } }];
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /reference a Claim within the bundle/);
});

test('both forms present: agreeing ids proceed, disagreeing ids are 400', async () => {
  const disagreeing = relatedUpdateBundle({ targetId: otherOfficeClaimId });
  claimEntry(disagreeing).id = claimId; // id form wins the binding, but the
  // disagreement is caught before any store access.
  const bad = await submitUpdate(disagreeing);
  assert.equal(bad.status, 400);
  assert.match(bad.json.issue[0].diagnostics, /disagree/);

  const agreeing = relatedUpdateBundle({ targetId: claimId });
  claimEntry(agreeing).id = claimId;
  const good = await submitUpdate(agreeing);
  assert.equal(good.status, 200);
});

test('related form: conflicting related targets are rejected', async () => {
  const bundle = relatedUpdateBundle({ targetId: claimId });
  claimEntry(bundle).related.push({ claim: { reference: `Claim/${otherOfficeClaimId}` } });
  // The second target is echoed too, so the conflict check (not the
  // include-in-bundle check) is what rejects the bundle.
  withTargetEcho(bundle, otherOfficeClaimId, UUIDS.target2);
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /conflicting Claim targets/);
});

test('related form: duplicate (agreeing) related entries are fine', async () => {
  const bundle = relatedUpdateBundle({ targetId: claimId });
  claimEntry(bundle).related.push({ claim: { reference: `Claim/${claimId}` } });
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 200);
});

test('non-Claim related references are accepted and ignored (still a new submission)', async () => {
  const bundle = buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 2), code: '93458' });
  claimEntry(bundle).related = [
    { claim: { reference: 'Coverage/coverage-member-alice' } },
    { claim: { reference: 'Practitioner/prov-foster' } },
  ];
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 201); // a NEW claim, not an update
  assert.notEqual(submitParts(res.json).claim.id, claimId);
});

test('malformed related entries are rejected', async () => {
  // Not an array.
  let bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = 'Claim/x';
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  assert.equal((await submitUpdate(bundle)).status, 400);

  // Entry without a claim reference.
  bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = [{ relationship: [] }];
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  assert.equal((await submitUpdate(bundle)).status, 400);

  // Garbage reference shape.
  bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = [{ claim: { reference: 'not a reference' } }];
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /FHIR reference/);
});

test('the related form still requires an update extension', async () => {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).related = [{ claim: { reference: `Claim/${claimId}` } }];
  withTargetEcho(bundle, claimId);
  // No infoChanged/infoCancelled/certificationType anywhere.
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /certificationType=3/);
});

test('an invalid Claim.id is rejected', async () => {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimEntry(bundle).id = 'not valid!';
  withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
  const res = await submitUpdate(bundle);
  assert.equal(res.status, 400);
  // Entry-level id validation fires first (it guards every resource).
  assert.match(res.json.issue[0].diagnostics, /Resource id is not a valid FHIR id/);
});

test('the related form still binds to the stored claim: cross-office is existence-hidden 404', async () => {
  // Foster (riverside) targets raman's (summit) claim through related.
  const res = await submitUpdate(relatedUpdateBundle({ targetId: otherOfficeClaimId }));
  assert.equal(res.status, 404);
});

test('the related form cancels through certificationType=3', async () => {
  const bundle = buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 3), code: '93458' });
  const submitted = await submitUpdate(bundle);
  assert.equal(submitted.status, 201);
  const targetId = submitParts(submitted.json).claim.id;

  const cancel = buildSubmitBundle({ date: addDays(SEED_DATES.demoServiceDate, 3), code: '93458' });
  claimEntry(cancel).related = [{ claim: { reference: `Claim/${targetId}` } }];
  claimEntry(cancel).extension = [certificationType('3')];
  withTargetEcho(cancel, targetId);
  const res = await submitUpdate(cancel);
  assert.equal(res.status, 200);
  assert.equal(submitParts(res.json).response.status, 'cancelled');
});