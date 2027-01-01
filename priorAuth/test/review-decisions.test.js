// $review decision shape (M2, §spec-36/37): decisions map to the IG's nested
// reviewAction extension carrying the X12 306 review action code (A1/A3/A4/
// A6/C); certified decisions (A1/A6) carry the stable authorization number
// in the `number` sub-extension; `modify` additionally produces a
// ClaimResponse.addItem linked by itemSequence with the authorized detail
// (itemAuthorizedDetail extension), and `approvedUnits` is only valid with
// `modify` — a partial-quantity approval IS the modify case.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES, addDays } from '../lib/seed-data.js';
import {
  EXTENSION_ITEM_AUTHORIZED_DETAIL,
  EXTENSION_REVIEW_ACTION,
  EXTENSION_REVIEW_ACTION_CODE,
  X12_REVIEW_ACTION_SYSTEM,
} from '../routes/fhir/fhir.service.js';
import {
  buildSubmitBundle,
  bootApp,
  demoTokens,
  makeItem,
  request,
  submitParts,
} from './helpers.js';

function itemOf(response, sequence) {
  const item = response.item.find((candidate) => candidate.itemSequence === sequence);
  assert.ok(item, `item ${sequence} must exist`);
  return item;
}

function reviewActionExt(response, sequence) {
  const item = itemOf(response, sequence);
  const ext = item.adjudication[0].extension.find(
    (candidate) => candidate.url === EXTENSION_REVIEW_ACTION,
  );
  assert.ok(ext, 'adjudication must carry the reviewAction extension');
  return ext;
}

function reviewCodeOf(response, sequence) {
  const codeExt = reviewActionExt(response, sequence).extension.find(
    (child) => child.url === EXTENSION_REVIEW_ACTION_CODE,
  );
  assert.ok(codeExt, 'reviewAction must carry the nested reviewActionCode');
  return codeExt.valueCodeableConcept.coding[0];
}

function reviewNumber(response, sequence) {
  return reviewActionExt(response, sequence).extension.find(
    (child) => child.url === 'number',
  )?.valueString;
}

let env;
let tokens;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
});

after(async () => {
  await env.cleanup();
});

// Submit a two-item claim for alice (her office's provider submits) and
// return { claimId, response, claim }.
async function submitTwoItemClaim(date) {
  const bundle = buildSubmitBundle({ date });
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.item = [
    makeItem({ sequence: 1, code: '93458', date }),
    makeItem({ sequence: 2, code: '93459', date }),
  ];
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);
  const parts = submitParts(res.json);
  return { claimId: parts.claim.id, response: parts.response, claim: parts.claim };
}

async function review(body) {
  return request(env.baseUrl, `/fhir/R4/Claim/${claimIdForTests}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body,
  });
}

// Each test submits its own claim; `review` targets the last one.
let claimIdForTests;

test('per-item decisions map to X12 306 codes in the nested reviewAction shape', async () => {
  const { claimId } = await submitTwoItemClaim(SEED_DATES.demoServiceDate);
  claimIdForTests = claimId;

  const res = await review({
    items: [
      { sequence: 1, decision: 'approve' },
      { sequence: 2, decision: 'deny' },
    ],
  });
  assert.equal(res.status, 200);

  // approve -> A1 'Certified in total', certified: carries the number.
  const coding = reviewCodeOf(res.json, 1);
  assert.deepEqual(coding, {
    system: X12_REVIEW_ACTION_SYSTEM,
    code: 'A1',
    display: 'Certified in total',
  });
  assert.match(reviewNumber(res.json, 1), /^AUTH-[0-9a-f]{8}-1$/);

  // deny -> A3 'Not Certified', NOT certified: no number sub-extension.
  assert.deepEqual(reviewCodeOf(res.json, 2), {
    system: X12_REVIEW_ACTION_SYSTEM,
    code: 'A3',
    display: 'Not Certified',
  });
  assert.equal(reviewNumber(res.json, 2), undefined);

  // R4 shape: item carries itemSequence + adjudication only (no detail,
  // no productOrService/quantity on the requested item).
  const item = itemOf(res.json, 1);
  assert.equal(item.productOrService, undefined);
  assert.equal(item.detail, undefined);
});

test('modify decision: A6 on the item, addItem carries the authorized detail', async () => {
  const { claimId, claim } = await submitTwoItemClaim(addDays(SEED_DATES.demoServiceDate, 1));
  claimIdForTests = claimId;
  const requested = claim.item.find((item) => item.sequence === 1).productOrService;

  const reason = { text: 'Service not fully justified.' };
  const res = await review({
    items: [{ sequence: 1, decision: 'modify', approvedUnits: 2, reason }],
  });
  assert.equal(res.status, 200);

  // The requested item stays in ClaimResponse.item, adjudicated A6.
  assert.equal(reviewCodeOf(res.json, 1).code, 'A6');
  assert.equal(reviewCodeOf(res.json, 1).display, 'Modified');
  const number = reviewNumber(res.json, 1);
  assert.match(number, /^AUTH-[0-9a-f]{8}-1$/);
  // The item-level reason lands on the item adjudication.
  assert.deepEqual(itemOf(res.json, 1).adjudication[0].reason, reason);

  // §spec-37: what was actually authorized comes back as an addItem.
  assert.equal(res.json.addItem.length, 1);
  const added = res.json.addItem[0];
  assert.deepEqual(added.itemSequence, [1]);
  // productOrService is copied from the requested claim item.
  assert.deepEqual(added.productOrService, requested);
  assert.deepEqual(added.quantity, { value: 2, unit: 'Units' });
  // The authorized detail rides in the itemAuthorizedDetail extension.
  const detail = added.extension.find((ext) => ext.url === EXTENSION_ITEM_AUTHORIZED_DETAIL);
  assert.ok(detail);
  const detailExt = detail.extension.find((ext) => ext.url === 'productOrServiceCode');
  assert.deepEqual(detailExt.valueCodeableConcept, requested);
  const quantityExt = detail.extension.find((ext) => ext.url === 'quantity');
  assert.deepEqual(quantityExt.valueQuantity, { value: 2, unit: 'Units' });
  // The addItem is adjudicated A1 under the SAME authorization number.
  assert.equal(added.adjudication[0].extension[0].extension.find((child) => child.url === EXTENSION_REVIEW_ACTION_CODE).valueCodeableConcept.coding[0].code, 'A1');
  assert.equal(
    added.adjudication[0].extension[0].extension.find((child) => child.url === 'number').valueString,
    number,
  );

  // Item 2 was not part of the decision: still pended.
  assert.equal(reviewCodeOf(res.json, 2).code, 'A4');
});

test('approvedUnits requires the modify decision; malformed reasons are rejected', async () => {
  const { claimId } = await submitTwoItemClaim(addDays(SEED_DATES.demoServiceDate, 2));
  claimIdForTests = claimId;

  // §spec-36: a partial-quantity approval IS the modify case — on any other
  // decision the quantity would have nowhere to land.
  for (const decision of ['approve', 'deny', 'pended']) {
    const res = await review({
      items: [{ sequence: 1, decision, approvedUnits: 2 }],
    });
    assert.equal(res.status, 400, `${decision} + approvedUnits must be rejected`);
    assert.equal(res.json.resourceType, 'OperationOutcome');
  }

  // reason must be a CodeableConcept, not a free-text string.
  const stringReason = await review({
    items: [{ sequence: 1, decision: 'approve', reason: 'not enough detail' }],
  });
  assert.equal(stringReason.status, 400);

  // A whole-claim reason requires a whole-claim decision...
  const orphanReason = await review({
    items: [{ sequence: 1, decision: 'approve' }],
    reason: { text: 'who does this belong to?' },
  });
  assert.equal(orphanReason.status, 400);

  // ...and a whole-claim reason must itself be a valid CodeableConcept
  // (an object that carries neither a coded value nor text).
  const badWholeReason = await review({ decision: 'approve', reason: {} });
  assert.equal(badWholeReason.status, 400);
});

test('whole-claim decision covers every item; the reason rides each adjudication', async () => {
  const { claimId } = await submitTwoItemClaim(addDays(SEED_DATES.demoServiceDate, 3));
  claimIdForTests = claimId;

  const reason = {
    coding: [
      {
        system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PATempCodes',
        code: 'additionalInformation',
      },
    ],
  };
  const res = await review({ decision: 'deny', reason });
  assert.equal(res.status, 200);
  for (const sequence of [1, 2]) {
    assert.equal(reviewCodeOf(res.json, sequence).code, 'A3');
    assert.deepEqual(itemOf(res.json, sequence).adjudication[0].reason, reason);
  }
});

test('enrichment edges: unit boundaries, reason shapes, merge order, CapabilityStatement', async () => {
  const { claimId } = await submitTwoItemClaim(addDays(SEED_DATES.demoServiceDate, 5));
  claimIdForTests = claimId;

  // approvedUnits: 0 is valid with modify (a fully-withheld quantity).
  const zero = await review({
    items: [{ sequence: 1, decision: 'modify', approvedUnits: 0 }],
  });
  assert.equal(zero.status, 200);
  assert.equal(zero.json.addItem[0].quantity.value, 0);

  // Negative and fractional units are rejected by the schema.
  for (const approvedUnits of [-1, 1.5]) {
    const res = await review({
      items: [{ sequence: 1, decision: 'modify', approvedUnits }],
    });
    assert.equal(res.status, 400, `approvedUnits ${approvedUnits} must be rejected`);
  }

  // Reason shapes: empty and malformed CodeableConcepts are rejected.
  for (const reason of [{}, { coding: [] }, { coding: [{}] }, []]) {
    const res = await review({
      items: [{ sequence: 1, decision: 'approve', reason }],
    });
    assert.equal(res.status, 400, `reason ${JSON.stringify(reason)} must be rejected`);
  }
  // Text-only reasons are valid.
  const textOnly = await review({
    items: [{ sequence: 1, decision: 'approve', reason: { text: 'Meets policy.' } }],
  });
  assert.equal(textOnly.status, 200);

  // Combined items + whole-claim decision: the whole-claim decision wins on
  // overlapping sequences (documented merge order).
  const combined = await review({
    decision: 'approve',
    items: [{ sequence: 1, decision: 'deny' }],
  });
  assert.equal(combined.status, 200);
  assert.equal(reviewCodeOf(combined.json, 1).code, 'A1');

  // The CapabilityStatement documents the enrichment fields.
  const metadata = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(metadata.status, 200);
  const claimResource = metadata.json.rest[0].resource.find(
    (entry) => entry.type === 'Claim',
  );
  const reviewOperation = claimResource.operation.find(
    (operation) => operation.name === 'review',
  );
  assert.match(reviewOperation.documentation, /approvedUnits/);
  assert.match(reviewOperation.documentation, /adjudication\.reason/);
});

test('re-deciding replaces the addItem and keeps the authorization number', async () => {
  const { claimId, response } = await submitTwoItemClaim(addDays(SEED_DATES.demoServiceDate, 4));
  claimIdForTests = claimId;

  const first = await review({
    items: [{ sequence: 1, decision: 'modify', approvedUnits: 3 }],
  });
  assert.equal(first.status, 200);
  const number = reviewNumber(first.json, 1);
  assert.equal(first.json.addItem.length, 1);

  // Approve afterwards: the latest decision is the whole truth — the addItem
  // is dropped and the item flips to A1 under the SAME authorization number.
  const second = await review({ items: [{ sequence: 1, decision: 'approve' }] });
  assert.equal(second.status, 200);
  assert.equal(reviewCodeOf(second.json, 1).code, 'A1');
  assert.equal(reviewNumber(second.json, 1), number);
  assert.equal(second.json.addItem, undefined);

  // The adjudication survives a plain ClaimResponse read.
  const read = await request(env.baseUrl, `/fhir/R4/ClaimResponse/${response.id}`, {
    token: tokens.foster,
  });
  assert.equal(read.status, 200);
  assert.equal(reviewCodeOf(read.json, 1).code, 'A1');
  assert.equal(read.json.addItem, undefined);
});