// CapabilityStatement for the FHIR R4 surface. Everything this server
// supports — interactions, search parameters, and operations — is declared
// here (FHIR servers are expected to publish one at [base]/metadata).

const FHIR_VERSION = '4.0.1';

function readInteraction(...codes) {
  return codes.map((code) => ({ code }));
}

function operation(name, documentation, definition) {
  const op = { name, documentation };
  // `definition` links to the IG's OperationDefinition when the package ships
  // one (Claim-submit / Claim-inquiry); example-specific operations have none.
  if (definition) {
    op.definition = definition;
  }
  return op;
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
                'http://hl7.org/fhir/us/davinci-pas/OperationDefinition/Claim-submit',
              ),
              operation(
                'inquiry',
                'Right-to-know inquiry about one or more claims. Entitled claims are returned ' +
                  'in an inquiry response bundle: ClaimResponse first, then each Claim echoed ' +
                  'under its request fullUrl, then the claim\'s persisted attachments.',
                'http://hl7.org/fhir/us/davinci-pas/OperationDefinition/Claim-inquiry',
              ),
              operation(
                'review',
                'EXAMPLE-SPECIFIC (not part of Da Vinci PAS): payer staff decide items. ' +
                  'The IG treats the payer backend as a black box; this operation stands in for it. ' +
                  'Decisions are approve | deny | pended | modify (X12 278 review action codes ' +
                  'A1/A3/A4/A6 per PAS §spec-36). Per-item decisions accept an optional reason ' +
                  '(CodeableConcept, landing as adjudication.reason); a "modify" decision also ' +
                  'accepts approvedUnits (integer >= 0) and returns the authorized detail as a ' +
                  'ClaimResponse.addItem with the itemAuthorizedDetail extension (§spec-37). ' +
                  'A whole-claim decision accepts a shared reason. Decisions without extras stay valid. ' +
                  'A pended item may also carry "attachmentRequests" (LOINC attachment codes, ' +
                  'X12 755 PWK01 codes, or the single 102089-0 questionnaire code), which creates ' +
                  'FAM Task resources (§ainfo-2/§ainfo-7) completed via Task/$submit-attachment.',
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
            interaction: readInteraction('read', 'search', 'create', 'update', 'delete'),
            documentation:
              'REST-hook subscriptions to the PAS subscription topic (§spec-55: the ' +
              'create/update/delete interactions required there are declared above); ' +
              'rest-hook channel type only (§spec-56); org-identifier filtered ' +
              '(§spec-58), creator-scoped (§spec-59); endpoints are restricted to this ' +
              "server's own origin.",
          },
          {
            type: 'Task',
            interaction: readInteraction('read', 'search'),
            documentation:
              'FAM (§ainfo-4..7): additional-information requests. $review creates one PAS ' +
              'Task per request type (PWK01 / LOINC / questionnaire) when a pended item ' +
              'carries attachmentRequests; providers see their office\'s tasks, payer ' +
              'reviewers see their own.',
            search: [
              {
                name: 'status',
                type: 'token',
                documentation: 'Exact Task status (requested | completed).',
              },
              {
                name: 'for',
                type: 'reference',
                documentation: 'The patient the task is about (bare id or Patient/{id}).',
              },
            ],
            operation: [
              operation(
                'submit-attachment',
                'EXAMPLE-SPECIFIC (the CDex $submit-attachment stand-in): POST ONE ' +
                  'DocumentReference (code tasks) or QuestionnaireResponse (questionnaire ' +
                  'tasks) to complete the task. The resource is appended to the claim\'s ' +
                  'attachments ($inquiry surfaces it) and the task flips to completed. ' +
                  'Requires pa.submit and office ownership of the task\'s claim.',
              ),
            ],
          },
          {
            type: 'Questionnaire',
            interaction: readInteraction('read'),
            documentation:
              'FAM questionnaire library stand-in (§ainfo-3/§ainfo-6): read-only, keyed ' +
              'by the TRN context id; no search surface.',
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