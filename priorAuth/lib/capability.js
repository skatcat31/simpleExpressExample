// CapabilityStatement for the FHIR R4 surface. Everything this server
// supports — interactions, search parameters, and operations — is declared
// here (FHIR servers are expected to publish one at [base]/metadata).

const FHIR_VERSION = '4.0.1';

function readInteraction(...codes) {
  return codes.map((code) => ({ code }));
}

function operation(name, documentation) {
  return { name, documentation };
}

export function buildCapabilityStatement() {
  return {
    resourceType: 'CapabilityStatement',
    status: 'active',
    date: new Date().toISOString(),
    kind: 'instance',
    fhirVersion: FHIR_VERSION,
    format: ['application/fhir+json'],
    implementation: {
      description:
        'SimpleExpress FHIR R4 prior-authorization example (Da Vinci PAS-style). ' +
        'Security: ES256 JWT bearer tokens; every claimed identity link is re-verified ' +
        'against the store on each request.',
    },
    rest: [
      {
        mode: 'server',
        documentation:
          'Base path /fhir/R4. Errors are returned as OperationOutcome. ' +
          '401 = missing/invalid token, 403 = wrong scope/role, 404 = nonexistent or not yours, ' +
          '412 = If-Match precondition failed. Reads expose ETag/Last-Modified; writes that ' +
          'modify an existing resource accept an optional If-Match header (412 on mismatch). ' +
          'Searches support _count (default 20, max 100) and an opaque page cursor for pagination.',
        resource: [
          {
            type: 'Claim',
            interaction: readInteraction('read', 'search'),
            search: [
              {
                name: 'patient',
                type: 'reference',
                documentation:
                  'The subject of care. Members may search only their own Patient.',
              },
              {
                name: 'created',
                type: 'date',
                documentation:
                  'The claim creation date. Bare value matches the exact date; ' +
                  'ge/le/gt/lt prefixes compare. Compared on the date part.',
              },
              {
                name: 'insurer',
                type: 'reference',
                documentation: 'Target payer Organization (bare id or Organization/{id}).',
              },
            ],
            operation: [
              operation(
                'submit',
                'Submit a new preauthorization request or a ClaimUpdate (cancel/modify). ' +
                  'Clinical/supporting entries (Condition, DocumentReference, QuestionnaireResponse, ' +
                  'MedicationRequest, Encounter, Location) are persisted with the claim as attachments ' +
                  'and returned by $inquiry; identity resources are not copied (the store stays the truth). ' +
                  'References inside persisted resources are canonicalized to durable Type/id forms.',
              ),
              operation(
                'inquiry',
                'Right-to-know inquiry about one or more claims. Entitled claims are returned as ' +
                  'Claim + ClaimResponse + the claim\'s persisted attachments.',
              ),
              operation(
                'review',
                'EXAMPLE-SPECIFIC (not part of Da Vinci PAS): payer staff decide items. ' +
                  'The IG treats the payer backend as a black box; this operation stands in for it. ' +
                  'Per-item decisions accept optional approvedUnits (integer >= 0, landing as ' +
                  'ClaimResponse.item.detail.quantity) and reason (CodeableConcept, landing as ' +
                  'adjudication.reason); a whole-claim decision accepts a shared reason. ' +
                  'Decisions without reasons stay valid.',
              ),
            ],
          },
          {
            type: 'ClaimResponse',
            interaction: readInteraction('read', 'search'),
            search: [
              {
                name: 'patient',
                type: 'reference',
                documentation:
                  'The subject of care. Members may search only their own Patient.',
              },
              {
                name: 'created',
                type: 'date',
                documentation:
                  'The response creation date. Bare value matches the exact date; ' +
                  'ge/le/gt/lt prefixes compare.',
              },
              {
                name: 'insurer',
                type: 'reference',
                documentation:
                  'EXAMPLE-SPECIFIC declaration: target payer Organization (bare id or Organization/{id}).',
              },
            ],
          },
          {
            type: 'Subscription',
            interaction: readInteraction('read', 'search', 'create', 'delete'),
            documentation: 'REST-hook subscriptions; endpoints are restricted to this server\'s own origin.',
          },
          {
            type: 'Patient',
            interaction: readInteraction('read'),
            documentation: 'Read-only; members may read only their own record.',
          },
          {
            type: 'Coverage',
            interaction: readInteraction('read'),
            documentation:
              'Read-only demo projection of the member\'s current coverage (id: coverage-{memberId}).',
          },
          {
            type: 'PractitionerRole',
            interaction: readInteraction('read'),
            documentation: 'Read-only; id: role-{linkId}.',
          },
          {
            type: 'Organization',
            interaction: readInteraction('read'),
          },
          {
            type: 'Practitioner',
            interaction: readInteraction('read'),
          },
        ],
      },
    ],
  };
}

export default { buildCapabilityStatement };