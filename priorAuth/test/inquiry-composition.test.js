// M5: inquiry & update composition. Inquiry side: the §spec-43
// productOrService service filter (match / silent exclusion /
// not-applicable), TRN-form lookup with the §spec-53 patient match and the
// §spec-47/48 "current results" guarantee, the §spec-50 suppression contact
// line, and the §spec-44 ClaimResponse-first composition. Update side: the
// §spec-68 stored-sequences superset rule, the §spec-70 certificationType-3
// requirement on cancelled items, whole-request cancel composition (§spec-67),
// and the conf-14 optional billablePeriod.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import { EXTENSION_REVIEW_ACTION, EXTENSION_REVIEW_ACTION_CODE } from '../routes/fhir/fhir.service.js';
import {
  PAS_EXT,
  TRN_SYSTEM,
  buildSubmitBundle,
  bootApp,
  certificationType,
  demoTokens,
  makeItem,
  request,
  submitParts,
} from './helpers.js';

const DAR_SYSTEM = 'http://terminology.hl7.org/CodeSystem/data-absent-reason';
const CPT_SYSTEM = 'http://www.ama-assn.org/go/cpt';
// This suite runs with a custom contact line so the env-driven §spec-50
// branch is covered (the default is exercised by the other suites).
const CONTACT = '1-800-555-0199';

let env;
let tokens;

function claimOf(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

function reviewCodeOf(response, sequence) {
  const item = (response.item ?? []).find((candidate) => candidate.itemSequence === sequence);
  const ext = (item?.adjudication ?? [])[0]?.extension?.find(
    (candidate) => candidate.url === EXTENSION_REVIEW_ACTION,
  );
  // §spec-36: the X12 306 code lives in the nested reviewActionCode.
  const codeExt = ext?.extension?.find((child) => child.url === EXTENSION_REVIEW_ACTION_CODE);
  return codeExt?.valueCodeableConcept?.coding?.[0]?.code;
}

// A $inquiry bundle with a single Claim entry shaped as given (id form,
// TRN form, or with an item filter — whatever the test passes in).
function inquiryBundle(claimResource, fullUrl) {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        fullUrl: fullUrl ?? 'urn:uuid:aaaaaaaa-0000-4000-8000-000000000001',
        resource: { resourceType: 'Claim', ...claimResource },
      },
    ],
  };
}

async function submitTwoItem() {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(bundle).item.push(makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }));
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);
  return submitParts(res.json).claim.id;
}

before(async () => {
  env = await bootApp({
    env: { PA_RATE_TOKEN_PER_MIN: '1000', PA_SUPPRESSION_CONTACT: CONTACT },
  });
  tokens = await demoTokens(env.baseUrl);
});
after(() => env.cleanup());

test('§spec-44: ClaimResponse leads the inquiry response and references the Claim', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({ id: claimId }, 'urn:uuid:cccccccc-0000-4000-8000-000000000044'),
  });
  assert.equal(res.status, 200);
  const [first, echoed] = res.json.entry;
  assert.equal(first.resource.resourceType, 'ClaimResponse');
  assert.equal(echoed.fullUrl, 'urn:uuid:cccccccc-0000-4000-8000-000000000044');
  assert.equal(echoed.resource.resourceType, 'Claim');
  // §spec-44: the Claim Inquiry Response references the Claim — the Data
  // Absent Reason branch never applies here (claims are always referenceable).
  assert.equal(first.resource.request.reference, `Claim/${echoed.resource.id}`);
});

test('§spec-43: productOrService filter matches, excludes, and honors not-applicable', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const inquire = (item) =>
    request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
      token: tokens.foster,
      method: 'POST',
      body: inquiryBundle({ id: claimId, item }),
    });

  // A matching coding returns the claim (CR + echoed Claim).
  let res = await inquire([
    { productOrService: { coding: [{ system: CPT_SYSTEM, code: '93458' }] } },
  ]);
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);
  assert.ok(res.json.entry.some((entry) => entry.resource.resourceType === 'ClaimResponse'));

  // A non-matching coding excludes the claim SILENTLY — no suppression
  // warning, because the filter is client intent, not access control.
  res = await inquire([
    { productOrService: { coding: [{ system: CPT_SYSTEM, code: '70553' }] } },
  ]);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.entry, []);

  // The data-absent-reason 'not-applicable' code means "no specific
  // service" — never a filter (§spec-43).
  res = await inquire([
    { productOrService: { coding: [{ system: DAR_SYSTEM, code: 'not-applicable' }] } },
  ]);
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);

  // A productOrService without codings carries no filter either.
  res = await inquire([{ productOrService: {} }]);
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);

  // Malformed filter shapes are 4xx, not silent passes.
  res = await inquire([{ productOrService: { coding: [{ system: CPT_SYSTEM }] } }]);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /string system and code/);
  res = await inquire(['not-an-object']);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must be an object/);

  // item itself must be an array when present.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({ id: claimId, item: 'not-an-array' }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must be an array/);

  // An item without productOrService carries no filter.
  res = await inquire([{}]);
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);

  // productOrService must be a CodeableConcept; its coding must be an array.
  res = await inquire([{ productOrService: '93458' }]);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /CodeableConcept/);
  res = await inquire([{ productOrService: { coding: '93458' } }]);
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /coding must be an array/);
});

test('TRN-form inquiry resolves by identifier with the §spec-53 patient match', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458', trn: 'TRN-INQ-0001' }),
  });
  assert.equal(submitted.status, 201);

  const inquireTrn = (patient) =>
    request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
      token: tokens.foster,
      method: 'POST',
      body: inquiryBundle({
        identifier: [{ system: TRN_SYSTEM, value: 'TRN-INQ-0001' }],
        ...(patient === undefined ? {} : { patient: { reference: patient } }),
      }),
    });

  // TRN + matching patient (referential form) → returned.
  let res = await inquireTrn('Patient/member-alice');
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);

  // Bare-id patient references normalize to the same comparison.
  res = await inquireTrn('member-alice');
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);

  // The TRN form REQUIRES a patient (§spec-53 member match).
  res = await inquireTrn();
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /must reference a Patient/);

  // A mismatched patient suppresses — the claim's existence is not confirmed.
  res = await inquireTrn('Patient/member-omar');
  assert.equal(res.status, 200);
  const outcome = res.json.entry.find((entry) => entry.resource.resourceType === 'OperationOutcome');
  assert.ok(outcome);
  assert.match(outcome.resource.issue[0].diagnostics, /1 referenced claim\(s\) was suppressed/);

  // An unknown TRN suppresses the same way.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({
      identifier: [{ system: TRN_SYSTEM, value: 'TRN-NOPE' }],
      patient: { reference: 'Patient/member-alice' },
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 1);
  assert.equal(res.json.entry[0].resource.resourceType, 'OperationOutcome');

  // Neither id nor identifier → 400.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({ status: 'active' }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /valid id or a TRN identifier/);

  // A malformed identifier entry is ignored; the valid one still resolves.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({
      identifier: [{ system: TRN_SYSTEM, value: 'TRN-INQ-0001' }, { bogus: true }],
      patient: { reference: 'Patient/member-alice' },
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);
});

test('TRN lookup returns the CURRENT results after a review (§spec-47/48)', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458', trn: 'TRN-INQ-0002' }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const reviewed = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(reviewed.status, 200);

  // The example never rotates TRNs (updates mutate the stored claim and
  // ClaimResponse in place), so the original TRN resolves to the approved —
  // i.e. CURRENT — authorization response.
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({
      identifier: [{ system: TRN_SYSTEM, value: 'TRN-INQ-0002' }],
      patient: { reference: 'Patient/member-alice' },
    }),
  });
  assert.equal(res.status, 200);
  const cr = res.json.entry.find((entry) => entry.resource.resourceType === 'ClaimResponse').resource;
  assert.equal(reviewCodeOf(cr, 1), 'A1');
});

test('§spec-50: the suppression warning offers the configured contact line', async () => {
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' }),
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  // Raman (Summit) is not entitled to Riverside's claim.
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.raman,
    method: 'POST',
    body: inquiryBundle({ id: claimId }),
  });
  assert.equal(res.status, 200);
  const outcome = res.json.entry.find((entry) => entry.resource.resourceType === 'OperationOutcome');
  assert.ok(outcome);
  assert.match(outcome.resource.issue[0].diagnostics, new RegExp(`call ${CONTACT}`));
});

test('§spec-68: an item-level update must include every current item', async () => {
  const claimId = await submitTwoItem();

  // Update touches only item 1 → 400 naming the missing sequence.
  const partial = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(partial).item.forEach((item) => {
    item.extension.push({ url: PAS_EXT.INFO_CHANGED, valueCode: 'changed' });
  });
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: partial,
  });
  assert.equal(res.status, 400);
  assert.match(
    res.json.issue[0].diagnostics,
    /must include every current item; missing item sequence 2/,
  );

  // A superset (existing items plus an addition) is fine.
  const superset = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  const added = makeItem({ sequence: 3, code: '80053', date: SEED_DATES.demoServiceDate });
  added.extension.push({ url: PAS_EXT.INFO_CHANGED, valueCode: 'changed' });
  claimOf(superset).item = [
    claimOf(superset).item[0],
    makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }),
    added,
  ];
  const ok = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: superset,
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(
    submitParts(ok.json).claim.item.map((item) => item.sequence),
    [1, 2, 3],
  );
});

test('§spec-70: cancelled items must carry certificationType 3', async () => {
  const claimId = await submitTwoItem();

  const withCancelledItem = (items) => {
    const bundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
    claimOf(bundle).item = items;
    return bundle;
  };
  const cancelMarker = (item) => {
    item.modifierExtension = [{ url: PAS_EXT.INFO_CANCELLED, valueBoolean: true }];
    return item;
  };

  // infoCancelled alone (certificationType still 'I') is not enough.
  let res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withCancelledItem([
      claimOf(buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' })).item[0],
      cancelMarker(makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate })),
    ]),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /Cancelled item 2 must carry certificationType 3/);

  // The unknown-sequence check wins over the certificationType check.
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withCancelledItem([
      makeItem({ code: '93458', date: SEED_DATES.demoServiceDate }),
      makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }),
      cancelMarker(makeItem({ sequence: 9, code: '93458', date: SEED_DATES.demoServiceDate })),
    ]),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /Cannot cancel unknown item sequence 9/);

  // With certificationType 3 the cancel goes through.
  const cancelled = cancelMarker(makeItem({ sequence: 2, code: '70551', date: SEED_DATES.demoServiceDate }));
  cancelled.extension = cancelled.extension.map((ext) =>
    ext.url === PAS_EXT.CERTIFICATION_TYPE ? certificationType('3') : ext,
  );
  res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: withCancelledItem([
      makeItem({ code: '93458', date: SEED_DATES.demoServiceDate }),
      cancelled,
    ]),
  });
  assert.equal(res.status, 200);
  assert.equal(reviewCodeOf(submitParts(res.json).response, 2), 'C');
});

test('whole-request cancel cancels every stored item, not just the listed ones', async () => {
  const claimId = await submitTwoItem();

  // The cancel bundle lists only item 1 — but cancelling the REQUEST
  // cancels all stored items (§spec-67: no items needed to cancel).
  const cancel = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  claimOf(cancel).extension = [certificationType('3')];
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancel,
  });
  assert.equal(res.status, 200);
  const { response } = submitParts(res.json);
  assert.equal(response.status, 'cancelled');
  assert.equal(reviewCodeOf(response, 1), 'C');
  assert.equal(reviewCodeOf(response, 2), 'C');
});

test('conf-14: billablePeriod is optional — undated claims submit and inquire', async () => {
  const bundle = buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458' });
  delete claimOf(bundle).billablePeriod;
  delete claimOf(bundle).item[0].servicedDate;
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(submitted.status, 201);
  const claimId = submitParts(submitted.json).claim.id;

  const res = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: inquiryBundle({ id: claimId }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.length, 2);

  // An empty billablePeriod is accepted too (no dates to check anywhere).
  const emptyPeriod = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  claimOf(emptyPeriod).billablePeriod = {};
  const ok = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: emptyPeriod,
  });
  assert.equal(ok.status, 201);

  // But a PRESENT billablePeriod still validates its bounds.
  const badPeriod = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  claimOf(badPeriod).billablePeriod = { start: '2027/02/15' };
  const bad = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: badPeriod,
  });
  assert.equal(bad.status, 400);
  assert.match(bad.json.issue[0].diagnostics, /billablePeriod\.start/);

  // The element itself must be a Period when present.
  const notAPeriod = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  claimOf(notAPeriod).billablePeriod = SEED_DATES.demoServiceDate;
  const shaped = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: notAPeriod,
  });
  assert.equal(shaped.status, 400);
  assert.match(shaped.json.issue[0].diagnostics, /must be a Period/);

  // A bad end bound is rejected the same way.
  const badEnd = buildSubmitBundle({ date: SEED_DATES.demoServiceDate });
  claimOf(badEnd).billablePeriod = { start: SEED_DATES.demoServiceDate, end: 'end-of-days' };
  const badEndRes = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: badEnd,
  });
  assert.equal(badEndRes.status, 400);
  assert.match(badEndRes.json.issue[0].diagnostics, /billablePeriod\.end/);
});