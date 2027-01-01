// ClaimResponse builders and Bundle helpers.
//
// R4 ground truth used here (verified against the canonical R4 Structure
// Definitions): ClaimResponse requires status, type, use, patient, created,
// insurer, and outcome (code: error|complete — the *processing* outcome, not
// the approval decision). The approval decision is conveyed per item through
// the PAS reviewAction extension on each item's adjudication, exactly as the
// Da Vinci PAS IG models payer adjudication.

import { randomUUID } from 'node:crypto';
import {
  fhirId,
  itemAuthorizedDetailExtension,
  meta,
  nowIso,
  reviewActionExtension,
} from './fhir.service.js';

export const ADJUDICATION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/adjudication';

// Simplified review decisions used by this example (documented in README),
// mapped to X12 306 review action codes in fhir.service.js:
// approved→A1, denied→A3, pended→A4, modify→A6 (§spec-36), cancelled→C.
export const REVIEW_PENDED = 'pended';
export const REVIEW_APPROVED = 'approved';
export const REVIEW_DENIED = 'denied';
export const REVIEW_MODIFY = 'modify';
export const REVIEW_CANCELLED = 'cancelled';

// Response-bundle profiles (profile-pas-response-bundle requires
// identifier/timestamp min 1; the inquiry variant requires timestamp).
export const PROFILE_PAS_RESPONSE_BUNDLE =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-pas-response-bundle';
export const PROFILE_PAS_INQUIRY_RESPONSE_BUNDLE =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-pas-inquiry-response-bundle';
// §spec-44: the first entry of an inquiry response is a Claim Inquiry
// Response (profile-claiminquiryresponse) — here that role is filled by the
// stored ClaimResponse, which references the Claim via `request`. The Data
// Absent Reason case does not apply: entitled claims are always
// referenceable. Resource-level profile stamps are not applied (the
// example stamps bundles only — documented simplification).

function submittedAdjudication(reviewCode, options = {}) {
  return {
    category: {
      coding: [{ system: ADJUDICATION_SYSTEM, code: 'submitted' }],
      text: 'Submitted',
    },
    extension: [reviewActionExtension(reviewCode, options)],
  };
}

// The authorization number carried in the reviewAction `number`
// sub-extension. Certified decisions (A1/A6) get one; it is stable per
// (response, item) so re-decisions keep the same authorization.
function authorizationNumber(response, sequence) {
  return `AUTH-${response.id.slice(0, 8)}-${sequence}`;
}

function pendedAdjudication() {
  return [submittedAdjudication(REVIEW_PENDED)];
}

// R4's ClaimResponse.item carries itemSequence (required) and adjudication
// (required) — and nothing else but note/detail/extensions. In particular it
// has NO productOrService/quantity element: authorized detail travels on
// ClaimResponse.addItem (§spec-36/37) or in extensions.
function responseItem(claimItem) {
  return {
    itemSequence: claimItem.sequence,
    adjudication: pendedAdjudication(),
  };
}

// Build the initial (pended) ClaimResponse for a newly submitted claim.
export function buildPendedClaimResponse(claimRecord) {
  const claim = claimRecord.resource;
  const insurer =
    claim.insurer ?? { reference: `Organization/${claimRecord.state.payerOrgId}` };
  // The TRN(s) of the request: an alternative matching key for
  // ClaimResponse.request.reference (§spec-30).
  const identifier = (claim.identifier ?? []).map((entry) => ({ ...entry }));
  return {
    resourceType: 'ClaimResponse',
    id: fhirId(),
    meta: meta(1),
    ...(identifier.length > 0 ? { identifier } : {}),
    status: 'active',
    type: claim.type,
    use: 'preauthorization',
    patient: claim.patient,
    created: nowIso(),
    insurer,
    request: { reference: `Claim/${claimRecord.id}` },
    outcome: 'complete',
    item: (claim.item ?? []).map(responseItem),
  };
}

export function bumpVersion(resource) {
  const next = Number(resource.meta?.versionId ?? 1) + 1;
  resource.meta = meta(next);
  return resource;
}

// Apply a per-item review decision to a ClaimResponse. Optional extras:
// `reason` (a CodeableConcept, validated at the route) lands on the
// adjudication element; `productOrService` + `quantity` (the authorized
// substitute detail, only meaningful for REVIEW_MODIFY) land on a
// ClaimResponse.addItem linked by itemSequence (§spec-36/37). Re-deciding an
// item replaces its adjudication and drops any earlier addItem for it —
// the latest decision is the whole truth.
export function applyItemDecision(response, sequence, reviewCode, extras = {}) {
  const item = (response.item ?? []).find((candidate) => candidate.itemSequence === sequence);
  if (!item) {
    return false;
  }
  const number = authorizationNumber(response, sequence);
  const adjudication = submittedAdjudication(reviewCode, { number });
  if (extras.reason !== undefined && extras.reason !== null) {
    adjudication.reason = extras.reason;
  }
  item.adjudication = [adjudication];
  if (Array.isArray(response.addItem)) {
    response.addItem = response.addItem.filter(
      (added) => !(added.itemSequence ?? []).includes(sequence),
    );
    if (response.addItem.length === 0) {
      // An emptied list is absence, not a persisted empty array.
      delete response.addItem;
    }
  }
  if (reviewCode === REVIEW_MODIFY) {
    // §spec-36: the requested item stays in ClaimResponse.item as A6
    // 'Modified'; §spec-37: what was actually authorized comes back as an
    // addItem (linked by itemSequence), adjudicated A1 under the same
    // authorization number, with the authorized detail in the
    // itemAuthorizedDetail extension.
    const quantity =
      Number.isInteger(extras.quantity) && extras.quantity >= 0 ? extras.quantity : undefined;
    response.addItem = [
      ...(response.addItem ?? []),
      {
        itemSequence: [sequence],
        productOrService: extras.productOrService,
        ...(quantity !== undefined ? { quantity: { value: quantity, unit: 'Units' } } : {}),
        extension: [
          itemAuthorizedDetailExtension({
            productOrService: extras.productOrService,
            quantity,
          }),
        ],
        adjudication: [submittedAdjudication(REVIEW_APPROVED, { number })],
      },
    ];
  }
  return true;
}

export function cancelClaimResponse(response) {
  response.status = 'cancelled';
  return response;
}

// Bundle helpers -----------------------------------------------------------

// searchset Bundle builder. Optional pagination: when `count` is given the
// resources are sliced to [offset, offset+count) and a `next` link is
// attached when more results remain. `total` is always the FULL match count
// (FHIR semantics), not the page size. Unpaginated callers (subscriptions)
// pass no pagination and get every resource.
export function searchBundle(resources, baseUrl, pagination = {}) {
  const total = resources.length;
  const { count, offset = 0, nextUrl } = pagination;
  const end = Number.isInteger(count) ? Math.min(offset + count, total) : total;
  const page = resources.slice(Math.min(offset, total), end);
  const bundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    total,
    entry: page.map((resource) => ({
      fullUrl: `${baseUrl}/fhir/R4/${resource.resourceType}/${resource.id}`,
      resource,
      search: { mode: 'match' },
    })),
  };
  if (typeof nextUrl === 'string' && end < total) {
    bundle.link = [{ relation: 'next', url: nextUrl }];
  }
  return bundle;
}

// PAS response bundle (§spec-30/33): the ClaimResponse goes FIRST under
// `urn:uuid:<its own id>`, followed by the resources the response echoes
// from the request — each under the fullUrl it had in the request. The
// identifier/timestamp satisfy profile-pas-response-bundle (min 1 each).
export function pasResponseBundle(claimResponse, echoEntries = []) {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    identifier: { system: 'urn:ietf:rfc:3986', value: `urn:uuid:${randomUUID()}` },
    timestamp: nowIso(),
    meta: { profile: [PROFILE_PAS_RESPONSE_BUNDLE] },
    entry: [
      { fullUrl: `urn:uuid:${claimResponse.id}`, resource: claimResponse },
      ...echoEntries,
    ],
  };
}

// $inquiry response bundle: ClaimResponse first (as in the IG's inquiry
// response example), then the echoed Claim and the claim's attachments.
// profile-pas-inquiry-response-bundle requires a timestamp; identifier is
// optional and omitted (an inquiry is a status read, not a transaction).
export function inquiryResponseBundle(entries) {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    timestamp: nowIso(),
    meta: { profile: [PROFILE_PAS_INQUIRY_RESPONSE_BUNDLE] },
    entry: entries,
  };
}

// §spec-49/50: claims the caller may not see (or that do not exist) are
// withheld; the warning SHOULD also offer an alternative mechanism (the
// config-driven contact line) for obtaining the information.
export function suppressedOutcome(count, contact) {
  const assistance =
    typeof contact === 'string' && contact !== ''
      ? ` If you need this information, call ${contact}.`
      : '';
  return {
    resourceType: 'OperationOutcome',
    issue: [
      {
        severity: 'warning',
        code: 'suppressed',
        diagnostics: `${count} referenced claim(s) ${count === 1 ? 'was' : 'were'} suppressed: you are not authorized to view them or they do not exist.${assistance}`,
      },
    ],
  };
}

export default {
  ADJUDICATION_SYSTEM,
  PROFILE_PAS_RESPONSE_BUNDLE,
  PROFILE_PAS_INQUIRY_RESPONSE_BUNDLE,
  REVIEW_PENDED,
  REVIEW_APPROVED,
  REVIEW_DENIED,
  REVIEW_MODIFY,
  REVIEW_CANCELLED,
  buildPendedClaimResponse,
  bumpVersion,
  applyItemDecision,
  cancelClaimResponse,
  searchBundle,
  pasResponseBundle,
  inquiryResponseBundle,
  suppressedOutcome,
};