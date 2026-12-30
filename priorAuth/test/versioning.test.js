// Optimistic concurrency (FHIR conditional operations): reads expose
// ETag/Last-Modified built from meta.versionId; $review and ClaimUpdate
// accept an optional If-Match header. A mismatch answers 412 (never a
// silent merge); without the header the write proceeds last-write-wins
// (documented). Lifecycle conflicts (409) take precedence over 412.

import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { SEED_DATES } from '../lib/seed-data.js';
import {
  buildSubmitBundle,
  bootApp,
  certificationType,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

const INFO_CHANGED = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged';

let env;
let tokens;
let claimId;
let responseId;

function withItemExtension(bundle, extension) {
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.item = claimEntry.resource.item.map((item) => ({
    ...item,
    // Append: the profile-required item extensions stay in place.
    extension: [...(item.extension ?? []), extension],
  }));
  return bundle;
}

async function currentEtag() {
  const read = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}`, { token: tokens.foster });
  assert.equal(read.status, 200);
  return read.headers.get('etag');
}

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
  const submitted = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
  });
  assert.equal(submitted.status, 201);
  const parts = submitParts(submitted.json);
  claimId = parts.claim.id;
  responseId = parts.response.id;
});

test('reads expose ETag and Last-Modified; new resources are version 1', async () => {
  const read = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}`, { token: tokens.foster });
  assert.equal(read.status, 200);
  assert.equal(read.json.meta.versionId, '1');
  assert.equal(read.headers.get('etag'), 'W/"1"');
  const lastModified = Date.parse(read.headers.get('last-modified') ?? '');
  assert.ok(!Number.isNaN(lastModified), 'Last-Modified must be a valid HTTP date');

  const responseRead = await request(env.baseUrl, `/fhir/R4/ClaimResponse/${responseId}`, {
    token: tokens.foster,
  });
  assert.equal(responseRead.status, 200);
  assert.equal(responseRead.headers.get('etag'), `W/"${responseRead.json.meta.versionId}"`);
});

test('$review honors If-Match: mismatch is 412, match succeeds and bumps the version', async () => {
  const etag = await currentEtag();
  const mismatch = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
    headers: { 'if-match': 'W/"99"' },
  });
  assert.equal(mismatch.status, 412);
  assert.equal(mismatch.json.resourceType, 'OperationOutcome');

  const ok = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
    headers: { 'if-match': etag },
  });
  assert.equal(ok.status, 200);
  // The Claim is the aggregate root: its version advances with the review.
  const read = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}`, { token: tokens.foster });
  assert.equal(read.json.meta.versionId, '2');
  assert.equal(read.headers.get('etag'), 'W/"2"');
});

test('a stale If-Match is rejected (two reviewers racing)', async () => {
  // Version is 2 now; a reviewer still holding W/"1" must not overwrite.
  const stale = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'deny' },
    headers: { 'if-match': 'W/"1"' },
  });
  assert.equal(stale.status, 412);

  const etag = await currentEtag();
  const fresh = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'deny' },
    headers: { 'if-match': etag },
  });
  assert.equal(fresh.status, 200);
});

test('If-Match "*" and an absent header are accepted (last-write-wins is documented)', async () => {
  const starred = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
    headers: { 'if-match': '*' },
  });
  assert.equal(starred.status, 200);

  const noHeader = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
  });
  assert.equal(noHeader.status, 200);
});

test('ClaimUpdate honors If-Match in quoted and bare forms', async () => {
  const etag = await currentEtag();
  const updateBundle = (code) => {
    const bundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
    withItemExtension(bundle, { url: INFO_CHANGED, valueCode: 'changed' });
    bundle.entry
      .find((entry) => entry.resource.resourceType === 'Claim')
      .resource.item[0].productOrService.coding[0].code = code;
    return bundle;
  };

  const mismatch = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateBundle('70553'),
    headers: { 'if-match': 'W/"1"' },
  });
  assert.equal(mismatch.status, 412);

  const ok = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateBundle('70553'),
    headers: { 'if-match': etag },
  });
  assert.equal(ok.status, 200);

  // Bare version forms are accepted too (re-read: the update just bumped).
  const nextEtag = await currentEtag();
  const bare = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: updateBundle('93458'),
    headers: { 'if-match': nextEtag.match(/"([^"]+)"/)[1] },
  });
  assert.equal(bare.status, 200);
});

test('lifecycle conflicts (409) take precedence over precondition failures (412)', async () => {
  const etag = await currentEtag();
  // Cancel the request, then try to review it with the stale etag: the
  // cancelled-state 409 must win over the 412.
  const cancelBundle = buildSubmitBundle({ claimId, date: SEED_DATES.demoServiceDate, code: '93458' });
  cancelBundle.entry
    .find((entry) => entry.resource.resourceType === 'Claim')
    .resource.extension = [certificationType('3')];
  const cancelled = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: cancelBundle,
    headers: { 'if-match': etag },
  });
  assert.equal(cancelled.status, 200);

  const reviewed = await request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token: tokens.meridian,
    method: 'POST',
    body: { decision: 'approve' },
    headers: { 'if-match': 'W/"1"' },
  });
  assert.equal(reviewed.status, 409);
});

test('after: cleanup', async () => {
  await env.cleanup();
});
