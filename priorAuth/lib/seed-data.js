// Seed data for the demo domain: organizations (offices and payer orgs),
// providers, provider-office links, members, plans, products, plan
// participations, pay spans, and accounts. Passwords are hashed by the store
// at seed time. Delete data/ to re-seed.
//
// Pay-span permutations deliberately include: an active span, a terminated
// span, a future-dated span, a gap between consecutive spans, and overlapping
// spans (latest-starting active span wins overlaps).

export const DEMO_PASSWORD = 'demo-password';

export const SEED_RECORDS = {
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
      activeFrom: '2024-03-01',
      status: 'active',
    },
    {
      id: 'link-alvarez-riverside',
      practitionerId: 'prov-alvarez',
      officeId: 'org-riverside',
      role: 'specialist',
      activeFrom: '2025-01-15',
      status: 'active',
    },
    {
      id: 'link-raman-summit',
      practitionerId: 'prov-raman',
      officeId: 'org-summit',
      role: 'specialist',
      activeFrom: '2025-06-01',
      status: 'active',
    },
    {
      // Historical link: proves terminated links are rejected even though the
      // practitioner and office still exist.
      id: 'link-alvarez-summit-historical',
      practitionerId: 'prov-alvarez',
      officeId: 'org-summit',
      role: 'specialist',
      activeFrom: '2023-01-01',
      activeTo: '2024-12-31',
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
      activeFrom: '2024-01-01',
      status: 'active',
    },
    {
      id: 'part-riverside-hmo',
      officeId: 'org-riverside',
      planId: 'plan-meridian-hmo',
      contractId: 'CTR-1002',
      activeFrom: '2025-01-01',
      status: 'active',
    },
    {
      id: 'part-summit-ppo',
      officeId: 'org-summit',
      planId: 'plan-meridian-ppo',
      contractId: 'CTR-1003',
      activeFrom: '2025-03-01',
      status: 'active',
    },
    {
      id: 'part-summit-cascade',
      officeId: 'org-summit',
      planId: 'plan-cascade-basic',
      contractId: 'CTR-1004',
      activeFrom: '2025-03-01',
      status: 'active',
    },
    {
      // Historical participation: riverside stopped contracting with cascade.
      id: 'part-riverside-cascade-historical',
      officeId: 'org-riverside',
      planId: 'plan-cascade-basic',
      contractId: 'CTR-1005',
      activeFrom: '2024-01-01',
      activeTo: '2025-12-31',
      status: 'terminated',
    },
  ],

  paySpans: [
    {
      id: 'span-alice-ppo',
      memberId: 'member-alice',
      planId: 'plan-meridian-ppo',
      activeFrom: '2026-01-01',
      activeTo: '2026-12-31',
      status: 'active',
      groupNumber: 'GRP-A1',
    },
    {
      // Terminated mid-period.
      id: 'span-alice-hmo-terminated',
      memberId: 'member-alice',
      planId: 'plan-meridian-hmo',
      activeFrom: '2025-01-01',
      activeTo: '2026-06-30',
      status: 'terminated',
      groupNumber: 'GRP-A1',
    },
    {
      // Future-dated renewal: not active yet.
      id: 'span-alice-ppo-2027',
      memberId: 'member-alice',
      planId: 'plan-meridian-ppo',
      activeFrom: '2027-01-01',
      activeTo: '2027-12-31',
      status: 'active',
      groupNumber: 'GRP-A1',
    },
    {
      id: 'span-omar-ppo',
      memberId: 'member-omar',
      planId: 'plan-meridian-ppo',
      activeFrom: '2026-07-01',
      activeTo: '2027-06-30',
      status: 'active',
      groupNumber: 'GRP-A2',
    },
    {
      // Overlaps span-omar-ppo; the latest-starting active span wins.
      id: 'span-omar-ppo-overlap',
      memberId: 'member-omar',
      planId: 'plan-meridian-ppo',
      activeFrom: '2026-08-01',
      activeTo: '2026-12-31',
      status: 'active',
      groupNumber: 'GRP-A2',
    },
    {
      // Future-dated HMO coverage for omar.
      id: 'span-omar-hmo-2027',
      memberId: 'member-omar',
      planId: 'plan-meridian-hmo',
      activeFrom: '2027-01-01',
      activeTo: '2027-12-31',
      status: 'active',
      groupNumber: 'GRP-A2',
    },
    {
      // First of two spans with a gap (2026-07-01 .. 2026-08-31) between them.
      id: 'span-lena-cas-first',
      memberId: 'member-lena',
      planId: 'plan-cascade-basic',
      activeFrom: '2026-01-01',
      activeTo: '2026-06-30',
      status: 'active',
      groupNumber: 'GRP-C1',
    },
    {
      id: 'span-lena-cas-second',
      memberId: 'member-lena',
      planId: 'plan-cascade-basic',
      activeFrom: '2026-09-01',
      activeTo: '2027-08-31',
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

export default SEED_RECORDS;
