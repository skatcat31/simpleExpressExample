// Search parameters (created / insurer) and pagination (_count + opaque page
// cursor) on the Claim and ClaimResponse surfaces, composed with the existing
// role scoping. Malformed parameters answer 400; the next-page link is built
// from the configured public origin.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES, addDays, addMonths } from '../lib/seed-data.js';
import {
  buildSubmitBundle,
  bootApp,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

let env;
let tokens;
const claimIds = {};

// Client-supplied `created` timestamps are search fixtures: only their
// ORDERING matters to the filter tests, so they are anchored relative to the
// seed anchor instead of wall-clock literals. a < c < d < b.
const createdFixture = addMonths(SEED_DATES.anchorISO, -12);
const created = {
  a: `${addDays(createdFixture, 4)}T09:00:00Z`,
  b: `${addDays(createdFixture, 78)}T09:00:00Z`,
  c: `${addDays(createdFixture, 31)}T09:00:00Z`,
  d: `${addDays(createdFixture, 40)}T09:00:00Z`,
};

function claimEntry(bundle) {
  return bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource;
}

async function submitClaim(options, created) {
  const bundle = buildSubmitBundle(options);
  claimEntry(bundle).created = created;
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);
  return submitParts(res.json).claim.id;
}

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
  claimIds.a = await submitClaim({ date: SEED_DATES.demoServiceDate }, created.a);
  claimIds.b = await submitClaim({ date: SEED_DATES.demoServiceDatePlus1 }, created.b);
  claimIds.c = await submitClaim({ memberId: 'member-omar', date: SEED_DATES.demoServiceDate }, created.c);
  claimIds.d = await submitClaim({ date: addDays(SEED_DATES.demoServiceDate, 2) }, created.d);
});

after(async () => {
  await env.cleanup();
});

test('created filter: prefixes and bare-date equality', async () => {
  const ge = await request(env.baseUrl, `/fhir/R4/Claim?created=ge${createdFixture}`, { token: tokens.foster });
  assert.equal(ge.status, 200);
  assert.equal(ge.json.total, 4);

  const lt = await request(env.baseUrl, `/fhir/R4/Claim?created=lt${addDays(createdFixture, 59)}`, { token: tokens.foster });
  assert.equal(lt.json.total, 3); // a, c, d — not b

  const exact = await request(env.baseUrl, `/fhir/R4/Claim?created=${addDays(createdFixture, 4)}`, { token: tokens.foster });
  assert.equal(exact.json.total, 1);
  assert.equal(exact.json.entry[0].resource.id, claimIds.a);

  const gt = await request(env.baseUrl, `/fhir/R4/Claim?created=gt${addDays(createdFixture, 4)}`, { token: tokens.foster });
  assert.equal(gt.json.total, 3); // b, c, d

  const le = await request(env.baseUrl, `/fhir/R4/Claim?created=le${addDays(createdFixture, 4)}`, { token: tokens.foster });
  assert.equal(le.json.total, 1);

  // Filters compose with each other.
  const combined = await request(
    env.baseUrl,
    `/fhir/R4/Claim?created=ge${addDays(createdFixture, 31)}&insurer=org-meridian`,
    { token: tokens.foster },
  );
  assert.equal(combined.status, 200);
  assert.equal(combined.json.total, 3); // b, c, d — all Meridian

  const combinedNoMatch = await request(
    env.baseUrl,
    `/fhir/R4/Claim?created=ge${addDays(createdFixture, 31)}&insurer=org-summit`,
    { token: tokens.foster },
  );
  assert.equal(combinedNoMatch.json.total, 0);
});

test('created filter: malformed values answer 400', async () => {
  for (const bad of ['created=2027-13-99', 'created=ge', 'created=geyesterday', 'created=2027-02-15T09:00:00Z']) {
    const res = await request(env.baseUrl, `/fhir/R4/Claim?${bad}`, { token: tokens.foster });
    assert.equal(res.status, 400, bad);
    assert.equal(res.json.resourceType, 'OperationOutcome');
  }
  // Repeated parameters are rejected, not silently picked.
  const repeated = await request(
    env.baseUrl,
    `/fhir/R4/Claim?created=ge${createdFixture}&created=lt${addDays(createdFixture, 59)}`,
    { token: tokens.foster },
  );
  assert.equal(repeated.status, 400);
});

test('insurer filter: bare ids, references, unknown payers, malformed shapes', async () => {
  const bare = await request(env.baseUrl, '/fhir/R4/Claim?insurer=org-meridian', { token: tokens.foster });
  assert.equal(bare.json.total, 4); // every seeded claim here is a Meridian claim

  const referenced = await request(env.baseUrl, '/fhir/R4/Claim?insurer=Organization/org-meridian', {
    token: tokens.foster,
  });
  assert.equal(referenced.json.total, 4);

  const unknown = await request(env.baseUrl, '/fhir/R4/Claim?insurer=org-summit', { token: tokens.foster });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.total, 0);

  for (const bad of ['insurer=..', 'insurer=Organization/a/b', 'insurer=foo/bar']) {
    const res = await request(env.baseUrl, `/fhir/R4/Claim?${bad}`, { token: tokens.foster });
    assert.equal(res.status, 400, bad);
  }
});

test('pagination: _count pages through results with a stable total', async () => {
  const first = await request(env.baseUrl, '/fhir/R4/Claim?_count=2', { token: tokens.foster });
  assert.equal(first.status, 200);
  assert.equal(first.json.total, 4);
  assert.equal(first.json.entry.length, 2);
  assert.ok(Array.isArray(first.json.link), 'a next link must be present');
  assert.equal(first.json.link[0].relation, 'next');

  // Follow the next link (absolute URL on the configured public origin).
  const second = await fetch(first.json.link[0].url, {
    headers: { authorization: `Bearer ${tokens.foster}` },
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.equal(secondBody.total, 4);
  assert.equal(secondBody.entry.length, 2);
  assert.equal(secondBody.link, undefined, 'no next link past the last page');

  // Walking every page collects each claim exactly once.
  const seen = new Set();
  let url = `${env.baseUrl}/fhir/R4/Claim?_count=1`;
  let guard = 0;
  while (url && guard < 10) {
    const page = await request(env.baseUrl, url.replace(env.baseUrl, ''), { token: tokens.foster });
    assert.equal(page.status, 200);
    for (const entry of page.json.entry) {
      assert.ok(!seen.has(entry.resource.id), 'no duplicates across pages');
      seen.add(entry.resource.id);
    }
    url = page.json.link?.[0]?.url;
    guard += 1;
  }
  assert.equal(seen.size, 4);
});

test('pagination: invalid and clamped _count, invalid page cursors', async () => {
  const zero = await request(env.baseUrl, '/fhir/R4/Claim?_count=0', { token: tokens.foster });
  assert.equal(zero.status, 400);
  const words = await request(env.baseUrl, '/fhir/R4/Claim?_count=abc', { token: tokens.foster });
  assert.equal(words.status, 400);

  // Over-cap counts are clamped to the server maximum, not rejected.
  const huge = await request(env.baseUrl, '/fhir/R4/Claim?_count=999', { token: tokens.foster });
  assert.equal(huge.status, 200);
  assert.equal(huge.json.entry.length, 4);
  assert.equal(huge.json.link, undefined);

  const badCursor = await request(env.baseUrl, '/fhir/R4/Claim?page=not-a-cursor', { token: tokens.foster });
  assert.equal(badCursor.status, 400);

  // A cursor past the end answers an empty page (not an error).
  const past = await request(env.baseUrl, `/fhir/R4/Claim?page=${Buffer.from('10').toString('base64url')}`, {
    token: tokens.foster,
  });
  assert.equal(past.status, 200);
  assert.equal(past.json.entry.length, 0);
  assert.equal(past.json.total, 4);
});

test('member scoping composes with filters and pagination', async () => {
  const mine = await request(
    env.baseUrl,
    `/fhir/R4/Claim?patient=Patient/member-alice&created=ge${createdFixture}`,
    { token: tokens.alice },
  );
  assert.equal(mine.status, 200);
  assert.equal(mine.json.total, 3); // alice's a, b, d — never omar's c

  const scoped = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-alice&insurer=org-meridian', {
    token: tokens.alice,
  });
  assert.equal(scoped.json.total, 3);

  const otherMember = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-omar', {
    token: tokens.alice,
  });
  assert.equal(otherMember.status, 404);

  const paged = await request(env.baseUrl, '/fhir/R4/Claim?patient=Patient/member-alice&_count=2', {
    token: tokens.alice,
  });
  assert.equal(paged.json.total, 3);
  assert.equal(paged.json.entry.length, 2);
  assert.ok(paged.json.link);
});

test('ClaimResponse search mirrors created / insurer filters and pagination', async () => {
  // Response `created` is server-stamped (now), so only stable boundaries.
  const recent = await request(env.baseUrl, '/fhir/R4/ClaimResponse?created=ge2000-01-01', {
    token: tokens.foster,
  });
  assert.equal(recent.json.total, 4);
  const ancient = await request(env.baseUrl, '/fhir/R4/ClaimResponse?created=lt2000-01-01', {
    token: tokens.foster,
  });
  assert.equal(ancient.json.total, 0);

  const insurer = await request(env.baseUrl, '/fhir/R4/ClaimResponse?insurer=org-meridian', {
    token: tokens.foster,
  });
  assert.equal(insurer.json.total, 4);
  const otherPayer = await request(env.baseUrl, '/fhir/R4/ClaimResponse?insurer=org-summit', {
    token: tokens.foster,
  });
  assert.equal(otherPayer.json.total, 0);

  const bad = await request(env.baseUrl, '/fhir/R4/ClaimResponse?created=nope', { token: tokens.foster });
  assert.equal(bad.status, 400);

  const paged = await request(env.baseUrl, '/fhir/R4/ClaimResponse?patient=Patient/member-alice&_count=2', {
    token: tokens.alice,
  });
  assert.equal(paged.status, 200);
  assert.equal(paged.json.total, 3);
  assert.equal(paged.json.entry.length, 2);
  assert.ok(paged.json.link);
});

test('the CapabilityStatement declares the new search parameters', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(res.status, 200);
  const claim = res.json.rest[0].resource.find((entry) => entry.type === 'Claim');
  const response = res.json.rest[0].resource.find((entry) => entry.type === 'ClaimResponse');
  for (const resource of [claim, response]) {
    const names = resource.search.map((search) => search.name);
    assert.ok(names.includes('patient'));
    assert.ok(names.includes('created'));
    assert.ok(names.includes('insurer'));
  }
});

test('the CapabilityStatement declares the IG operations and Subscription interactions', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/metadata');
  assert.equal(res.status, 200);
  const claim = res.json.rest[0].resource.find((entry) => entry.type === 'Claim');
  const ops = Object.fromEntries(
    claim.operation.map((op) => [op.name, op.definition ?? null]),
  );
  // The package ships OperationDefinitions for both standard operations.
  assert.equal(
    ops.submit,
    'http://hl7.org/fhir/us/davinci-pas/OperationDefinition/Claim-submit',
  );
  assert.equal(
    ops.inquiry,
    'http://hl7.org/fhir/us/davinci-pas/OperationDefinition/Claim-inquiry',
  );
  // $review is example-specific: declared, but with no IG OperationDefinition.
  assert.ok(claim.operation.some((op) => op.name === 'review'));
  assert.equal(ops.review, null);

  // §spec-55: create/update/delete interactions for Subscription are declared.
  const subscription = res.json.rest[0].resource.find(
    (entry) => entry.type === 'Subscription',
  );
  const interactions = subscription.interaction.map((entry) => entry.code);
  for (const code of ['create', 'update', 'delete']) {
    assert.ok(interactions.includes(code), `missing ${code} interaction`);
  }

  // Task/$submit-attachment (example-specific FAM completion) is declared.
  const task = res.json.rest[0].resource.find((entry) => entry.type === 'Task');
  assert.ok(task.operation.some((op) => op.name === 'submit-attachment'));
});
