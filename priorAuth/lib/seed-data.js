// Seed data for the demo domain: organizations (offices and payer orgs),
// providers, provider-office links, members, plans, products, plan
// participations, pay spans, and accounts. Passwords are hashed by the store
// at seed time. Delete data/ to re-seed.
//
// ALL DATES ARE ANCHORED TO SEED TIME, never to wall-clock literals: every
// window below is computed from `anchor` (the moment data/ is first created)
// via SEED_DATES, so the demo keeps working whenever it is run. Tests and the
// demo script must use SEED_DATES (exported below) instead of hardcoded
// dates. Re-anchoring requires deleting data/ first.
//
// Pay-span permutations deliberately include: an active span, a terminated
// span, a future-dated span, a gap between consecutive spans, overlapping
// spans (latest-starting active span wins overlaps), and an EXPLICITLY
// EXPIRED span (status still 'active' but activeTo has passed — coverage that
// lapsed by time, not by termination).

export const DEMO_PASSWORD = 'demo-password';

// --- date helpers (ISO calendar dates, lexicographically comparable) --------

export function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

export function addMonths(iso, months) {
  const [year, month, day] = iso.split('-').map(Number);
  return isoDate(new Date(Date.UTC(year, month - 1 + months, day)));
}

export function addDays(iso, days) {
  const [year, month, day] = iso.split('-').map(Number);
  return isoDate(new Date(Date.UTC(year, month - 1, day + days)));
}

// The date map every consumer derives its dates from. `anchor` defaults to
// "now"; SEED_DATES is computed once per process so the store's seed records
// and the tests' assertions share one anchor.
export function seedDates(anchor = new Date()) {
  const a = isoDate(anchor);
  return {
    anchorISO: a,
    // The date demos and tests submit against: inside every "current" window.
    demoServiceDate: a,
    demoServiceDatePlus1: addDays(a, 1),
    // Current coverage window (±6 months around the anchor).
    currentWindowStart: addMonths(a, -6),
    currentWindowEnd: addMonths(a, 6),
    currentMidDate: addMonths(a, -3),
    // Future-dated renewal window.
    renewalStart: addMonths(a, 7),
    renewalEnd: addMonths(a, 18),
    // Past every seeded span.
    beyondAllSpans: addMonths(a, 24),
    // Lena: first span, gap, second span.
    lenaFirstStart: addMonths(a, -12),
    lenaFirstEnd: addMonths(a, -4),
    lenaSecondStart: addMonths(a, -2),
    lenaSecondEnd: addMonths(a, 10),
    lenaFirstDate: addMonths(a, -6),
    lenaGapDate: addMonths(a, -3),
    lenaSecondDate: addMonths(a, -1),
    // Omar: base span plus a later-starting overlap inside it.
    omarBaseStart: addMonths(a, -6),
    omarBaseEnd: addMonths(a, 6),
    omarOverlapStart: addMonths(a, -4),
    omarOverlapEnd: addMonths(a, 1),
    omarBaseOnlyDate: addMonths(a, -5),
    omarOverlapDate: addMonths(a, -2),
    // Alice's explicitly expired cascade span.
    expiredSpanFrom: addMonths(a, -18),
    expiredSpanTo: addMonths(a, -1),
    // Alice's terminated HMO span.
    terminatedHmoStart: addMonths(a, -24),
    terminatedHmoEnd: addMonths(a, -6),
    // Links and participations.
    linkActiveFrom: addMonths(a, -24),
    linkHistoricalFrom: addMonths(a, -36),
    linkHistoricalTo: addMonths(a, -12),
    participationHistoricalFrom: addMonths(a, -30),
    participationHistoricalTo: addMonths(a, -12),
  };
}

export const SEED_DATES = seedDates();

// --- seed records -----------------------------------------------------------

// Builds the record map from a seed-dates map (default: this process's
// SEED_DATES, so store seeding and test assertions share one anchor).
export function buildSeedRecords(dates = SEED_DATES) {
  const d = dates;

  return {
    organizations: [
      {
        id: 'org-riverside',
        kind: 'office',
        name: 'Riverside Family Practice',
        identifier: {
          system: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-npi',
          value: '1902000001',
        },
        address: [
          { line: ['482 Riverside Drive'], city: 'Fairview', state: 'OH', postalCode: '43001' },
        ],
      },
      {
        id: 'org-summit',
        kind: 'office',
        name: 'Summit Specialty Clinic',
        identifier: {
          system: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-npi',
          value: '1902000002',
        },
        address: [
          { line: ['17 Summit Avenue'], city: 'Fairview', state: 'OH', postalCode: '43002' },
        ],
      },
      {
        id: 'org-meridian',
        kind: 'payer',
        name: 'Blue Meridian Health',
        identifier: {
          system: 'http://example.org/fhir/payer-registry',
          value: 'PAYER-MERIDIAN',
        },
      },
      {
        id: 'org-cascade',
        kind: 'payer',
        name: 'Cascade Care Plans',
        identifier: {
          system: 'http://example.org/fhir/payer-registry',
          value: 'PAYER-CASCADE',
        },
      },
    ],

    providers: [
      { id: 'prov-foster', name: [{ family: 'Foster', given: ['Alexandra'] }], npi: '1235000001' },
      { id: 'prov-alvarez', name: [{ family: 'Alvarez', given: ['Miguel'] }], npi: '1235000002' },
      { id: 'prov-raman', name: [{ family: 'Raman', given: ['Priya'] }], npi: '1235000003' },
    ],

    providerOfficeLinks: [
      {
        id: 'link-foster-riverside',
        practitionerId: 'prov-foster',
        officeId: 'org-riverside',
        role: 'primary-care',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        id: 'link-alvarez-riverside',
        practitionerId: 'prov-alvarez',
        officeId: 'org-riverside',
        role: 'specialist',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        id: 'link-raman-summit',
        practitionerId: 'prov-raman',
        officeId: 'org-summit',
        role: 'specialist',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        // Historical link: proves terminated links are rejected even though the
        // practitioner and office still exist.
        id: 'link-alvarez-summit-historical',
        practitionerId: 'prov-alvarez',
        officeId: 'org-summit',
        role: 'specialist',
        activeFrom: d.linkHistoricalFrom,
        activeTo: d.linkHistoricalTo,
        status: 'terminated',
      },
    ],

    members: [
      {
        id: 'member-alice',
        name: [{ family: 'Novak', given: ['Alice'] }],
        memberIds: [
          { payerOrgId: 'org-meridian', system: 'http://example.org/fhir/member-id', value: 'MB-MER-0001' },
          { payerOrgId: 'org-cascade', system: 'http://example.org/fhir/member-id', value: 'MB-CAS-0009' },
        ],
      },
      {
        id: 'member-omar',
        name: [{ family: 'Haddad', given: ['Omar'] }],
        memberIds: [
          { payerOrgId: 'org-meridian', system: 'http://example.org/fhir/member-id', value: 'MB-MER-0002' },
        ],
      },
      {
        id: 'member-lena',
        name: [{ family: 'Fischer', given: ['Lena'] }],
        memberIds: [
          { payerOrgId: 'org-cascade', system: 'http://example.org/fhir/member-id', value: 'MB-CAS-0010' },
        ],
      },
    ],

    plans: [
      { id: 'plan-meridian-ppo', payerOrgId: 'org-meridian', name: 'Meridian PPO' },
      { id: 'plan-meridian-hmo', payerOrgId: 'org-meridian', name: 'Meridian HMO' },
      { id: 'plan-cascade-basic', payerOrgId: 'org-cascade', name: 'Cascade Basic' },
    ],

    planProducts: [
      {
        id: 'prod-ppo-cath',
        planId: 'plan-meridian-ppo',
        name: 'Cardiac catheterization',
        serviceCodes: ['93458', '93459'],
        priorAuthRequired: true,
      },
      {
        id: 'prod-ppo-imaging',
        planId: 'plan-meridian-ppo',
        name: 'Advanced imaging (MRI)',
        serviceCodes: ['70551', '70553'],
        priorAuthRequired: true,
      },
      {
        id: 'prod-ppo-lab',
        planId: 'plan-meridian-ppo',
        name: 'Comprehensive metabolic panel',
        serviceCodes: ['80053'],
        priorAuthRequired: false,
      },
      {
        id: 'prod-ppo-knee',
        planId: 'plan-meridian-ppo',
        name: 'Knee arthroscopy',
        serviceCodes: ['29881'],
        priorAuthRequired: true,
      },
      {
        id: 'prod-hmo-cath',
        planId: 'plan-meridian-hmo',
        name: 'Cardiac catheterization',
        serviceCodes: ['93458'],
        priorAuthRequired: true,
      },
      {
        id: 'prod-cascade-lab',
        planId: 'plan-cascade-basic',
        name: 'Comprehensive metabolic panel',
        serviceCodes: ['80053'],
        priorAuthRequired: false,
      },
    ],

    planParticipations: [
      {
        id: 'part-riverside-ppo',
        officeId: 'org-riverside',
        planId: 'plan-meridian-ppo',
        contractId: 'CTR-1001',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        id: 'part-riverside-hmo',
        officeId: 'org-riverside',
        planId: 'plan-meridian-hmo',
        contractId: 'CTR-1002',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        id: 'part-summit-ppo',
        officeId: 'org-summit',
        planId: 'plan-meridian-ppo',
        contractId: 'CTR-1003',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        id: 'part-summit-cascade',
        officeId: 'org-summit',
        planId: 'plan-cascade-basic',
        contractId: 'CTR-1004',
        activeFrom: d.linkActiveFrom,
        status: 'active',
      },
      {
        // Historical participation: riverside stopped contracting with cascade.
        id: 'part-riverside-cascade-historical',
        officeId: 'org-riverside',
        planId: 'plan-cascade-basic',
        contractId: 'CTR-1005',
        activeFrom: d.participationHistoricalFrom,
        activeTo: d.participationHistoricalTo,
        status: 'terminated',
      },
    ],

    paySpans: [
      {
        // Alice's current Meridian PPO coverage: spans ±6 months around the
        // seed anchor, so demo submissions dated "today" always resolve.
        id: 'span-alice-ppo-current',
        memberId: 'member-alice',
        planId: 'plan-meridian-ppo',
        activeFrom: d.currentWindowStart,
        activeTo: d.currentWindowEnd,
        status: 'active',
        groupNumber: 'GRP-A1',
      },
      {
        // Terminated mid-period: fails on STATUS, not on dates.
        id: 'span-alice-hmo-terminated',
        memberId: 'member-alice',
        planId: 'plan-meridian-hmo',
        activeFrom: d.terminatedHmoStart,
        activeTo: d.terminatedHmoEnd,
        status: 'terminated',
        groupNumber: 'GRP-A1',
      },
      {
        // Future-dated renewal: not active yet for current service dates.
        id: 'span-alice-ppo-renewal',
        memberId: 'member-alice',
        planId: 'plan-meridian-ppo',
        activeFrom: d.renewalStart,
        activeTo: d.renewalEnd,
        status: 'active',
        groupNumber: 'GRP-A1',
      },
      {
        // Explicitly EXPIRED by date: status is still 'active', but activeTo
        // has passed — coverage that lapsed by TIME, not by termination. Any
        // service date after activeTo fails date-based re-verification (compare
        // span-alice-hmo-terminated, which fails on status instead). Alice's
        // Cascade participation via Summit (part-summit-cascade) is ACTIVE and
        // her MB-CAS-0009 slice resolves, so a claim through that office with
        // a current service date is rejected for lapse alone.
        id: 'span-alice-cas-expired',
        memberId: 'member-alice',
        planId: 'plan-cascade-basic',
        activeFrom: d.expiredSpanFrom,
        activeTo: d.expiredSpanTo,
        status: 'active',
        groupNumber: 'GRP-A3',
      },
      {
        id: 'span-omar-ppo',
        memberId: 'member-omar',
        planId: 'plan-meridian-ppo',
        activeFrom: d.omarBaseStart,
        activeTo: d.omarBaseEnd,
        status: 'active',
        groupNumber: 'GRP-A2',
      },
      {
        // Overlaps span-omar-ppo; the latest-starting active span wins.
        id: 'span-omar-ppo-overlap',
        memberId: 'member-omar',
        planId: 'plan-meridian-ppo',
        activeFrom: d.omarOverlapStart,
        activeTo: d.omarOverlapEnd,
        status: 'active',
        groupNumber: 'GRP-A2',
      },
      {
        // Future-dated HMO coverage for omar.
        id: 'span-omar-hmo-renewal',
        memberId: 'member-omar',
        planId: 'plan-meridian-hmo',
        activeFrom: d.renewalStart,
        activeTo: d.renewalEnd,
        status: 'active',
        groupNumber: 'GRP-A2',
      },
      {
        // First of two spans with a deliberate gap between them
        // (lenaFirstEnd .. lenaSecondStart).
        id: 'span-lena-cas-first',
        memberId: 'member-lena',
        planId: 'plan-cascade-basic',
        activeFrom: d.lenaFirstStart,
        activeTo: d.lenaFirstEnd,
        status: 'active',
        groupNumber: 'GRP-C1',
      },
      {
        id: 'span-lena-cas-second',
        memberId: 'member-lena',
        planId: 'plan-cascade-basic',
        activeFrom: d.lenaSecondStart,
        activeTo: d.lenaSecondEnd,
        status: 'active',
        groupNumber: 'GRP-C1',
      },
    ],

    accounts: [
      {
        id: 'acct-foster',
        username: 'dr.foster',
        role: 'provider',
        status: 'active',
        links: { practitionerId: 'prov-foster', officeId: 'org-riverside' },
      },
      {
        id: 'acct-alvarez',
        username: 'dr.alvarez',
        role: 'provider',
        status: 'active',
        links: { practitionerId: 'prov-alvarez', officeId: 'org-riverside' },
      },
      {
        id: 'acct-raman',
        username: 'dr.raman',
        role: 'provider',
        status: 'active',
        links: { practitionerId: 'prov-raman', officeId: 'org-summit' },
      },
      {
        id: 'acct-meridian-reviewer',
        username: 'payer.meridian',
        role: 'payerReviewer',
        status: 'active',
        links: { payerOrgId: 'org-meridian' },
      },
      {
        id: 'acct-alice',
        username: 'member.alice',
        role: 'member',
        status: 'active',
        links: { memberId: 'member-alice' },
      },
      {
        id: 'acct-omar',
        username: 'member.omar',
        role: 'member',
        status: 'active',
        links: { memberId: 'member-omar' },
      },
      {
        id: 'acct-lena',
        username: 'member.lena',
        role: 'member',
        status: 'active',
        links: { memberId: 'member-lena' },
      },
    ],

    // FAM (§ainfo-3/§ainfo-6): a sample payer Questionnaire standing in for
    // the payer's DTR library. The id IS the TRN context id — a claim whose
    // TRN is this value, pended with the 102089-0 LOINC code, resolves its
    // questionnaire-context Task input to this Questionnaire.
    questionnaires: [
      {
        resourceType: 'Questionnaire',
        id: 'TRN-102089-0001',
        status: 'active',
        title: 'Clinical Needs Review',
        item: [
          {
            linkId: 'clinical-summary',
            type: 'group',
            item: [
              { linkId: 'primary-diagnosis', type: 'string' },
              { linkId: 'supporting-notes', type: 'text' },
            ],
          },
        ],
      },
    ],

    // FAM Tasks are runtime records (created by $review, completed by
    // $submit-attachment); the collection starts empty.
    tasks: [],
  };
}