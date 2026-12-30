// Richer $review decisions (M5): per-item approvedUnits and reason, and a
// whole-claim shared reason. All enrichment fields are optional — plain
// decisions stay valid — and land on standard R4 elements:
// item.detail.quantity and adjudication.reason.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  buildSubmitBundle,
  bootApp,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

const PAS_EXT = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition';

function claimEntry(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

function reviewCodeOf(response, sequence) {
  const item = response.item.find((candidate) => candidate.sequence === sequence);
  const ext = item.adjudication[0].extension.find(
    (candidate) => candidate.url === `${PAS_EXT}/extension-reviewAction`,
  );
  return ext.extension[0].valueCode;
}

let env;
let tokens;
let claimId;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);

  // A two-item claim (93458 + 70551 both resolve on the seeded plan).
  const bundle = buildSubmitBundle({ date: '2027-02-15', code: '93458' });
  claimEntry(bundle).item.push({
    sequence: 2,
    productOrService: {
      coding: [{ system: 'http://www.ama-assn.org/go/cpt', code: '70551' }],
    },
    servicedDate: '2027-02-15',
  });
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(submitted.status, 201);
  claimId = submitParts(submitted.json).claim.id;
});

after(async () => {
  await env.cleanup();
});

function review(body, token = tokens.meridian) {
  return request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token,
    method: 'POST',
    body,
  });
}

test('approvedUnits land as item.detail.quantity alongside productOrService', async () => {
  const res = await review({
    items: [{ sequence: 1, decision: 'approve', approvedUnits: 12 }],
  });
  assert.equal(res.status, 200);
  const item = res.json.item.find((candidate) => candidate.sequence === 1);
  assert.deepEqual(item.detail.quantity, { value: 12 });
  assert.equal(item.detail.productOrService.coding[0].code, '93458');
  assert.equal(reviewCodeOf(res.json, 1), 'approved');
});

test('approvedUnits: 0 is valid, negative and fractional values are 400', async () => {
  const zero = await review({ items: [{ sequence: 1, decision: 'deny', approvedUnits: 0 }] });
  assert.equal(zero.status, 200);
  assert.deepEqual(
    zero.json.item.find((candidate) => candidate.sequence === 1).detail.quantity,
    { value: 0 },
  );

  assert.equal((await review({ items: [{ sequence: 1, decision: 'approve', approvedUnits: -1 }] })).status, 400);
  assert.equal((await review({ items: [{ sequence: 1, decision: 'approve', approvedUnits: 1.5 }] })).status, 400);
  assert.equal((await review({ items: [{ sequence: 1, decision: 'approve', approvedUnits: '12' }] })).status, 400);
});

test('per-item reason lands as adjudication.reason', async () => {
  const reason = {
    coding: [
      {
        system: 'http://terminology.hl7.org/CodeSystem/adjudication',
        code: 'not-medically-necessary',
      },
    ],
    text: 'Not medically necessary for this indication.',
  };
  const res = await review({
    items: [{ sequence: 1, decision: 'deny', reason }],
  });
  assert.equal(res.status, 200);
  const item = res.json.item.find((candidate) => candidate.sequence === 1);
  assert.deepEqual(item.adjudication[0].reason, reason);
  assert.equal(reviewCodeOf(res.json, 1), 'denied');
});

test('reason shapes: text-only is valid; empty/garbage shapes are 400', async () => {
  const textOnly = await review({
    items: [{ sequence: 1, decision: 'pended', reason: { text: 'Awaiting records' } }],
  });
  assert.equal(textOnly.status, 200);
  assert.deepEqual(textOnly.json.item.find((candidate) => candidate.sequence === 1).adjudication[0].reason, {
    text: 'Awaiting records',
  });

  for (const bad of [
    { reason: 'not a concept' },
    { reason: { coding: [] } },
    { reason: { coding: [{ system: 'x' }] } },
    { reason: { coding: [{ code: '' }] } },
    { reason: {} },
    { reason: 42 },
  ]) {
    const res = await review({ items: [{ sequence: 1, decision: 'approve', ...bad }] });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

test('deny without a reason stays valid (backward compatible)', async () => {
  const res = await review({ items: [{ sequence: 2, decision: 'deny' }] });
  assert.equal(res.status, 200);
  const item = res.json.item.find((candidate) => candidate.sequence === 2);
  assert.equal(item.adjudication[0].reason, undefined);
  assert.equal(reviewCodeOf(res.json, 2), 'denied');
});

test('a whole-claim decision accepts a shared reason on every item', async () => {
  const reason = { coding: [{ system: 'http://example.org/rules', code: 'MP-12' }] };
  const res = await review({ decision: 'approve', reason });
  assert.equal(res.status, 200);
  for (const item of res.json.item) {
    assert.deepEqual(item.adjudication[0].reason, reason);
  }
  assert.equal(reviewCodeOf(res.json, 1), 'approved');
  assert.equal(reviewCodeOf(res.json, 2), 'approved');
});

test('a whole-claim reason requires the whole-claim decision', async () => {
  const res = await review({
    items: [{ sequence: 1, decision: 'approve' }],
    reason: { coding: [{ code: 'orphan' }] },
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /requires a whole-claim "decision"/);
});

test('a whole-claim reason must also be a valid CodeableConcept', async () => {
  const res = await review({ decision: 'approve', reason: { coding: [] } });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /CodeableConcept/);
});

test('combined items + decision: the whole-claim decision wins the overlap', async () => {
  const itemReason = { coding: [{ code: 'item-specific' }] };
  const claimReason = { coding: [{ code: 'whole-claim' }] };
  const res = await review({
    items: [{ sequence: 1, decision: 'deny', reason: itemReason, approvedUnits: 5 }],
    decision: 'approve',
    reason: claimReason,
  });
  assert.equal(res.status, 200);
  const first = res.json.item.find((candidate) => candidate.sequence === 1);
  // Decision code and reason come from the whole-claim pass (applied last);
  // the item's approved quantity survives on the detail.
  assert.equal(reviewCodeOf(res.json, 1), 'approved');
  assert.deepEqual(first.adjudication[0].reason, claimReason);
  assert.deepEqual(first.detail.quantity, { value: 5 });
  const second = res.json.item.find((candidate) => candidate.sequence === 2);
  assert.equal(reviewCodeOf(res.json, 2), 'approved');
  assert.deepEqual(second.adjudication[0].reason, claimReason);
});

test('reasons and quantities persist and survive a ClaimResponse read', async () => {
  const res = await review({
    items: [{ sequence: 1, decision: 'approve', approvedUnits: 3, reason: { text: 'Partial approval' } }],
  });
  assert.equal(res.status, 200);
  const reread = await request(env.baseUrl, `/fhir/R4/ClaimResponse/${res.json.id}`, {
    token: tokens.meridian,
  });
  assert.equal(reread.status, 200);
  const item = reread.json.item.find((candidate) => candidate.sequence === 1);
  assert.deepEqual(item.detail.quantity, { value: 3 });
  assert.deepEqual(item.adjudication[0].reason, { text: 'Partial approval' });
});

test('the CapabilityStatement documents the enrichment fields', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(res.status, 200);
  const claim = res.json.rest[0].resource.find((entry) => entry.type === 'Claim');
  const review = claim.operation.find((operation) => operation.name === 'review');
  assert.match(review.documentation, /approvedUnits/);
  assert.match(review.documentation, /adjudication\.reason/);
});