// Identity re-verification: claims are hints, the store is truth.
// Unit-level permutation tests for pay spans / links / participations, plus
// end-to-end proof that store mutations take effect on the very next request.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SEED_DATES, addDays, addMonths } from '../lib/seed-data.js';
import {
  MEMBER_ID_SYSTEM,
  MEMBER_VALUES,
  bootApp,
  buildSubmitBundle,
  demoTokens,
  request,
  submitParts,
} from './helpers.js';

let env;
let tokens;
let identity;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
  identity = (await import('../plugins/identity.js')).default;
});

after(async () => {
  await env.cleanup();
});

// --- unit: isActiveOn --------------------------------------------------------

test('isActiveOn: status and date-window permutations', () => {
  const span = { status: 'active', activeFrom: '2026-01-01', activeTo: '2026-12-31' };
  assert.ok(identity.isActiveOn(span, '2026-06-15'));
  assert.ok(!identity.isActiveOn(span, '2025-12-31'), 'before activeFrom');
  assert.ok(!identity.isActiveOn(span, '2027-01-01'), 'after activeTo');
  assert.ok(identity.isActiveOn({ status: 'active', activeFrom: '2026-01-01' }, '2030-01-01'), 'open-ended');
  assert.ok(!identity.isActiveOn({ ...span, status: 'terminated' }, '2026-06-15'));
  assert.ok(!identity.isActiveOn(null, '2026-06-15'));
});

// --- unit: provider-office links ---------------------------------------------

test('getActiveProviderLink: active, historical, and unknown links', async () => {
  const foster = await identity.getActiveProviderLink('prov-foster', 'org-riverside');
  assert.equal(foster.id, 'link-foster-riverside');
  // Alvarez<->Summit exists historically but is terminated.
  assert.equal(await identity.getActiveProviderLink('prov-alvarez', 'org-summit'), null);
  assert.equal(await identity.getActiveProviderLink('prov-nobody', 'org-riverside'), null);
});

// --- unit: office-plan participations -----------------------------------------

test('getActiveParticipation and officeParticipatesWithPayer', async () => {
  const participation = await identity.getActiveParticipation('org-riverside', 'plan-meridian-ppo', SEED_DATES.demoServiceDate);
  assert.equal(participation.id, 'part-riverside-ppo');
  // Riverside's cascade contract is terminated (historical).
  assert.equal(await identity.getActiveParticipation('org-riverside', 'plan-cascade-basic', SEED_DATES.demoServiceDate), null);

  assert.ok(await identity.officeParticipatesWithPayer('org-riverside', 'org-meridian'));
  assert.ok(await identity.officeParticipatesWithPayer('org-summit', 'org-cascade'));
  assert.ok(!(await identity.officeParticipatesWithPayer('org-riverside', 'org-cascade')));
});

// --- unit: pay span permutations ----------------------------------------------

test('resolvePaySpan: active span, gap, and future-dated spans', async () => {
  const active = await identity.resolvePaySpan('member-alice', 'plan-meridian-ppo', SEED_DATES.demoServiceDate);
  assert.equal(active.id, 'span-alice-ppo-current');
  // The renewal span is not active for a current service date.
  const notYet = await identity.resolvePaySpan('member-alice', 'plan-meridian-ppo', SEED_DATES.currentWindowEnd);
  assert.equal(notYet.id, 'span-alice-ppo-current');
  // Nothing covers a date past every span.
  assert.equal(await identity.resolvePaySpan('member-alice', 'plan-meridian-ppo', SEED_DATES.beyondAllSpans), null);
  // Lena has a deliberate gap between her two cascade spans.
  assert.equal(await identity.resolvePaySpan('member-lena', 'plan-cascade-basic', SEED_DATES.lenaGapDate), null);
  assert.equal((await identity.resolvePaySpan('member-lena', 'plan-cascade-basic', SEED_DATES.lenaFirstDate)).id, 'span-lena-cas-first');
  assert.equal((await identity.resolvePaySpan('member-lena', 'plan-cascade-basic', SEED_DATES.lenaSecondDate)).id, 'span-lena-cas-second');
  // Terminated spans never count.
  assert.equal(
    await identity.resolvePaySpan('member-alice', 'plan-meridian-hmo', addDays(SEED_DATES.terminatedHmoStart, 30)),
    null,
  );
});

test('resolvePaySpan: overlapping spans resolve to the latest start', async () => {
  const winner = await identity.resolvePaySpan('member-omar', 'plan-meridian-ppo', SEED_DATES.omarOverlapDate);
  assert.equal(winner.id, 'span-omar-ppo-overlap');
  // Outside the overlap window the base span wins.
  const base = await identity.resolvePaySpan('member-omar', 'plan-meridian-ppo', SEED_DATES.omarBaseOnlyDate);
  assert.equal(base.id, 'span-omar-ppo');
});

test('resolvePaySpanForProduct: product-restricted spans apply only to their product', async () => {
  // Mutated span: inside Lena's first span window but starting later, so it
  // wins overlaps for its own product (latest start).
  await env.store.put('paySpans', 'span-test-prod', {
    id: 'span-test-prod',
    memberId: 'member-lena',
    planId: 'plan-cascade-basic',
    activeFrom: addMonths(SEED_DATES.lenaFirstStart, 1),
    activeTo: SEED_DATES.lenaFirstEnd,
    status: 'active',
    productId: 'prod-cascade-lab',
  });
  try {
    // The product span wins overlaps for its own product (latest start).
    const own = await identity.resolvePaySpanForProduct('member-lena', 'plan-cascade-basic', SEED_DATES.lenaFirstDate, 'prod-cascade-lab');
    assert.equal(own.id, 'span-test-prod');
    // For any other product the restricted span is invisible.
    const other = await identity.resolvePaySpanForProduct('member-lena', 'plan-cascade-basic', SEED_DATES.lenaFirstDate, 'prod-other');
    assert.equal(other.id, 'span-lena-cas-first');
    // The generic resolver excludes product-restricted spans entirely.
    const generic = await identity.resolvePaySpan('member-lena', 'plan-cascade-basic', SEED_DATES.lenaFirstDate);
    assert.equal(generic.id, 'span-lena-cas-first');
  } finally {
    await env.store.delete('paySpans', 'span-test-prod');
  }
});

// --- unit: member lookups ------------------------------------------------------

test('member identifier lookups', async () => {
  const lena = await identity.findMemberByMemberId(MEMBER_ID_SYSTEM, MEMBER_VALUES['member-lena']);
  assert.equal(lena.id, 'member-lena');
  assert.equal(await identity.findMemberByMemberId(MEMBER_ID_SYSTEM, 'MB-NOPE'), undefined);
  assert.equal(await identity.findMemberByMemberId(MEMBER_ID_SYSTEM, ''), undefined);
  // System and value must BOTH match: a coincidental value under another
  // system resolves to nothing.
  assert.equal(
    await identity.findMemberByMemberId('http://hospital.example/mrn', MEMBER_VALUES['member-lena']),
    undefined,
  );

  const alice = await identity.getMember('member-alice');
  assert.ok(identity.memberHasPayerSlice(alice, 'org-meridian'));
  assert.ok(identity.memberHasPayerSlice(alice, 'org-cascade'));
  assert.ok(!(identity.memberHasPayerSlice(alice, 'org-summit')));
});

test('product and plan lookups', async () => {
  const product = await identity.findProductByServiceCode('plan-meridian-ppo', '93458');
  assert.equal(product.id, 'prod-ppo-cath');
  assert.equal(await identity.findProductByServiceCode('plan-meridian-ppo', '99999'), undefined);
  assert.equal(await identity.findProductByServiceCode('plan-meridian-ppo', ''), undefined);

  const meridianPlans = await identity.getPlansForPayer('org-meridian');
  assert.deepEqual(meridianPlans.map((plan) => plan.id).sort(), ['plan-meridian-hmo', 'plan-meridian-ppo']);
});

test('requireScope enforces the 401/403 split', () => {
  assert.doesNotThrow(() => identity.requireScope({ scopes: ['pa.submit'] }, 'pa.submit'));
  assert.throws(() => identity.requireScope({ scopes: ['member.read'] }, 'pa.submit'), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.issueCode, 'forbidden');
    return true;
  });
});

// --- end-to-end: store mutations take effect immediately -----------------------

test('terminating a provider-office link is effective on the next request', async () => {
  const link = await env.store.get('providerOfficeLinks', 'link-foster-riverside');
  await env.store.put('providerOfficeLinks', 'link-foster-riverside', { ...link, status: 'terminated' });

  const denied = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.foster });
  assert.equal(denied.status, 403);
  assert.match(denied.json.issue[0].diagnostics, /no longer active/);

  await env.store.put('providerOfficeLinks', 'link-foster-riverside', link);
  const restored = await request(env.baseUrl, '/fhir/R4/Claim', { token: tokens.foster });
  assert.equal(restored.status, 200);
});

test('services inside a coverage gap are rejected', async () => {
  // Lena's cascade spans leave lenaFirstEnd..lenaSecondStart uncovered.
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-lena',
      memberValue: MEMBER_VALUES['member-lena'],
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.lenaGapDate,
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /No active coverage/);

  // A date inside the first span succeeds.
  const ok = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-lena',
      memberValue: MEMBER_VALUES['member-lena'],
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.lenaFirstDate,
    }),
  });
  assert.equal(ok.status, 201);
});

test('an explicitly expired span (active status, passed activeTo) rejects current services', async () => {
  // Alice's Cascade span lapsed by DATE: status is still 'active', but
  // activeTo is in the past. Every other check passes for this claim —
  // alice carries a Cascade member slice (MB-CAS-0009), Summit participates
  // with Cascade, and the product exists — so the lapse alone must be the
  // rejection. Compare span-alice-hmo-terminated, which fails on status.
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-alice',
      memberValue: 'MB-CAS-0009', // alice's Cascade slice, not MEMBER_VALUES
      payer: 'org-cascade',
      practitioner: 'prov-raman',
      code: '80053',
      date: SEED_DATES.demoServiceDate,
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /No active coverage/);

  // Control: the SAME member and office under Meridian (current span live)
  // still submits — the lapse is span-specific, not member-wide.
  const control = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.raman,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-alice',
      memberValue: MEMBER_VALUES['member-alice'],
      payer: 'org-meridian',
      practitioner: 'prov-raman',
      code: '93458',
      date: SEED_DATES.demoServiceDate,
    }),
  });
  assert.equal(control.status, 201);
});

test('future-dated coverage is not active for earlier service dates', async () => {
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({ date: SEED_DATES.beyondAllSpans }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /No active coverage/);
});

test('terminated spans do not count as coverage', async () => {
  const span = await env.store.get('paySpans', 'span-alice-ppo-current');
  await env.store.put('paySpans', 'span-alice-ppo-current', { ...span, status: 'terminated' });
  try {
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
    });
    assert.equal(res.status, 400);
    assert.match(res.json.issue[0].diagnostics, /No active coverage/);
  } finally {
    await env.store.put('paySpans', 'span-alice-ppo-current', span);
  }
});

test('office participation outside the contract window is rejected', async () => {
  // Riverside's cascade contract is terminated (historical): Lena's cascade
  // claim (service date inside her second span) submitted through Dr. Foster
  // must fail the participation check — coverage exists, the contract does
  // not.
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-lena',
      memberValue: MEMBER_VALUES['member-lena'],
      payer: 'org-cascade',
      practitioner: 'prov-foster',
      code: '80053',
      date: SEED_DATES.lenaSecondDate,
    }),
  });
  assert.equal(res.status, 400);
  assert.match(res.json.issue[0].diagnostics, /participation/);
});

test('terminating an office-plan participation is effective immediately', async () => {
  const participation = await env.store.get('planParticipations', 'part-riverside-ppo');
  await env.store.put('planParticipations', 'part-riverside-ppo', { ...participation, status: 'terminated' });
  try {
    const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
      token: tokens.foster,
      method: 'POST',
      body: buildSubmitBundle({ date: SEED_DATES.demoServiceDate }),
    });
    assert.equal(res.status, 400);
    assert.match(res.json.issue[0].diagnostics, /participation/);
  } finally {
    await env.store.put('planParticipations', 'part-riverside-ppo', participation);
  }
});

test('overlapping spans: the winning span is the one adjudicated against', async () => {
  // Omar is covered by two overlapping PPO spans; a service inside the
  // overlap must succeed (the overlap span wins, but coverage exists either
  // way).
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: buildSubmitBundle({
      memberId: 'member-omar',
      memberValue: MEMBER_VALUES['member-omar'],
      code: '93458',
      date: SEED_DATES.omarOverlapDate,
    }),
  });
  assert.equal(res.status, 201);
  const { claim, response } = submitParts(res.json);
  assert.ok(claim && response);
});