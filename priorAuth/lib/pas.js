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
  meta,
  nowIso,
  reviewActionExtension,
} from './fhir.js';

export const ADJUDICATION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/adjudication';

// Simplified review codes used by this example (documented in README):
export const REVIEW_PENDED = 'pended';
export const REVIEW_APPROVED = 'approved';
export const REVIEW_DENIED = 'denied';
export const REVIEW_CANCELLED = 'cancelled';

function pendedAdjudication() {
  return [
    {
      category: {
        coding: [{ system: ADJUDICATION_SYSTEM, code: 'submitted' }],
        text: 'Submitted',
      },
      extension: [reviewActionExtension(REVIEW_PENDED)],
    },
  ];
}

function responseItem(claimItem) {
  const item = {
    sequence: claimItem.sequence,
    adjudication: pendedAdjudication(),
  };
  if (claimItem.productOrService) {
    item.detail = {
      sequence: claimItem.sequence,
      productOrService: claimItem.productOrService,
    };
  }
  return item;
}

// Build the initial (pended) ClaimResponse for a newly submitted claim.
export function buildPendedClaimResponse(claimRecord) {
  const claim = claimRecord.resource;
  const insurer =
    claim.insurer ?? { reference: `Organization/${claimRecord.state.payerOrgId}` };
  return {
    resourceType: 'ClaimResponse',
    id: fhirId(),
    meta: meta(1),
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
// adjudication element; `quantity` (a non-negative integer) becomes the
// item detail's approved quantity. Callers that pass no extras get the
// original behavior.
export function applyItemDecision(response, sequence, reviewCode, extras = {}) {
  const item = (response.item ?? []).find((candidate) => candidate.sequence === sequence);
  if (!item) {
    return false;
  }
  const adjudication = {
    category: {
      coding: [{ system: ADJUDICATION_SYSTEM, code: 'submitted' }],
      text: 'Submitted',
    },
    extension: [reviewActionExtension(reviewCode)],
  };
  if (extras.reason !== undefined && extras.reason !== null) {
    adjudication.reason = extras.reason;
  }
  item.adjudication = [adjudication];
  if (Number.isInteger(extras.quantity) && extras.quantity >= 0) {
    item.detail = {
      ...(item.detail ?? {}),
      sequence,
      quantity: { value: extras.quantity },
    };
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

export function collectionBundle(...resources) {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: resources
      .filter(Boolean)
      .map((resource) => ({ fullUrl: `urn:uuid:${randomUUID()}`, resource })),
  };
}

export function suppressedOutcome(count) {
  return {
    resourceType: 'OperationOutcome',
    issue: [
      {
        severity: 'warning',
        code: 'suppressed',
        diagnostics: `${count} referenced claim(s) ${count === 1 ? 'was' : 'were'} suppressed: you are not authorized to view them or they do not exist.`,
      },
    ],
  };
}

export default {
  ADJUDICATION_SYSTEM,
  REVIEW_PENDED,
  REVIEW_APPROVED,
  REVIEW_DENIED,
  REVIEW_CANCELLED,
  buildPendedClaimResponse,
  bumpVersion,
  applyItemDecision,
  cancelClaimResponse,
  searchBundle,
  collectionBundle,
  suppressedOutcome,
};