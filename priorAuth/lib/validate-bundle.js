// Structural validation of PAS request bundles ($submit / $inquiry).
//
// Rules follow the Da Vinci PAS IG request-bundle expectations, simplified
// for the example and documented in README:
//   - Bundle type must be "collection";
//   - every entry needs a unique urn:uuid: fullUrl and a whitelisted
//     resourceType (unknown *elements* inside resources are ignored, per
//     FHIR §spec-25 — unknown resource *types* are rejected);
//   - exactly one Claim, with use=preauthorization (required pattern),
//     status=active, and the R4-required elements present and well-formed;
//   - item sequences unique; supportingInfo sequences unique;
//   - every Reference inside the Claim resolves within the bundle (by
//     fullUrl or ResourceType/id);
//   - ClaimUpdate flows (Claim.id present, or a Claim.related entry naming
//     the target claim) must carry at least one update extension:
//     certificationType=3 (cancel request), infoCancelled, or infoChanged.

import { HttpError } from './errors.js';
import {
  ALLOWED_BUNDLE_RESOURCE_TYPES,
  EXTENSION_CERTIFICATION_TYPE,
  EXTENSION_INFO_CANCELLED,
  EXTENSION_INFO_CHANGED,
  getExtension,
  hasExtension,
} from './fhir.js';

const ID_RE = /^[A-Za-z0-9-.]{1,64}$/;
const FULLURL_RE = /^urn:uuid:[0-9a-fA-F-]{36}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

function bad(diagnostics, expression, issueCode = 'invalid') {
  throw new HttpError(400, diagnostics, { issueCode, expression: [expression] });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, field, expression) {
  if (typeof value !== 'string' || value.trim() === '') {
    bad(`${field} is required`, expression, 'required');
  }
  return value;
}

function requireCodeableConcept(value, field, expression) {
  if (!isPlainObject(value) || !Array.isArray(value.coding) || value.coding.length === 0) {
    bad(`${field} must be a CodeableConcept with at least one coding`, expression);
  }
  for (const coding of value.coding) {
    requireString(coding?.code, `${field} coding code`, expression);
  }
  return value;
}

function requireReference(value, field, expression) {
  if (!isPlainObject(value) || typeof value.reference !== 'string' || value.reference === '') {
    bad(`${field} must be a Reference with a reference string`, expression, 'required');
  }
  return value.reference;
}

function validateEntry(entry, index) {
  if (!isPlainObject(entry)) {
    bad(`Bundle.entry[${index}] must be an object`, `Bundle.entry[${index}]`);
  }
  if (typeof entry.fullUrl !== 'string' || !FULLURL_RE.test(entry.fullUrl)) {
    bad(
      `Bundle.entry[${index}].fullUrl must be a unique urn:uuid: URL`,
      `Bundle.entry[${index}].fullUrl`,
    );
  }
  const resource = entry.resource;
  if (!isPlainObject(resource) || typeof resource.resourceType !== 'string') {
    bad(`Bundle.entry[${index}].resource must be a FHIR resource`, `Bundle.entry[${index}].resource`);
  }
  if (!ALLOWED_BUNDLE_RESOURCE_TYPES.has(resource.resourceType)) {
    bad(
      `Resource type ${resource.resourceType} is not allowed in a PAS request bundle`,
      `Bundle.entry[${index}].resource.resourceType`,
    );
  }
  if (resource.id !== undefined && (typeof resource.id !== 'string' || !ID_RE.test(resource.id))) {
    bad(`Resource id is not a valid FHIR id`, `Bundle.entry[${index}].resource.id`);
  }
  return resource;
}

function validateClaim(claim) {
  if (claim.use !== 'preauthorization') {
    bad('Claim.use must be "preauthorization" for prior authorization', 'Claim.use', 'required');
  }
  if (claim.status !== 'active') {
    bad('Claim.status must be "active" when submitting', 'Claim.status');
  }
  requireString(claim.created, 'Claim.created', 'Claim.created');
  if (!DATETIME_RE.test(claim.created)) {
    bad('Claim.created must be a valid FHIR dateTime', 'Claim.created');
  }
  requireCodeableConcept(claim.type, 'Claim.type', 'Claim.type');
  requireCodeableConcept(claim.priority, 'Claim.priority', 'Claim.priority');

  requireReference(claim.patient, 'Claim.patient', 'Claim.patient');
  requireReference(claim.provider, 'Claim.provider', 'Claim.provider');
  requireReference(claim.insurer, 'Claim.insurer', 'Claim.insurer');

  if (!Array.isArray(claim.insurance) || claim.insurance.length === 0) {
    bad('Claim.insurance must contain at least one coverage', 'Claim.insurance', 'required');
  }
  claim.insurance.forEach((insurance, index) => {
    if (!Number.isInteger(insurance?.sequence) || insurance.sequence < 1) {
      bad('Claim.insurance[].sequence must be a positive integer', `Claim.insurance[${index}].sequence`);
    }
    requireReference(insurance?.coverage, 'Claim.insurance[].coverage', `Claim.insurance[${index}].coverage`);
  });

  if (!Array.isArray(claim.item) || claim.item.length === 0) {
    bad('Claim.item must contain at least one service line', 'Claim.item', 'required');
  }
  const sequences = new Set();
  claim.item.forEach((item, index) => {
    if (!Number.isInteger(item?.sequence) || item.sequence < 1) {
      bad('Claim.item[].sequence must be a positive integer', `Claim.item[${index}].sequence`);
    }
    if (sequences.has(item.sequence)) {
      bad(`Duplicate Claim.item sequence ${item.sequence}`, `Claim.item[${index}].sequence`);
    }
    sequences.add(item.sequence);
    requireCodeableConcept(item?.productOrService, 'Claim.item[].productOrService', `Claim.item[${index}].productOrService`);
    if (
      item.servicedDate !== undefined &&
      (typeof item.servicedDate !== 'string' || !DATE_RE.test(item.servicedDate))
    ) {
      bad('Claim.item[].servicedDate must be a valid FHIR date', `Claim.item[${index}].servicedDate`);
    }
    if (item.servicedPeriod !== undefined) {
      if (!isPlainObject(item.servicedPeriod) || !DATE_RE.test(item.servicedPeriod.start ?? '')) {
        bad(
          'Claim.item[].servicedPeriod must be a Period with a start date',
          `Claim.item[${index}].servicedPeriod`,
        );
      }
    }
  });

  if (!isPlainObject(claim.billablePeriod) || !DATE_RE.test(claim.billablePeriod.start ?? '')) {
    bad(
      'Claim.billablePeriod.start is required (a date, or use it as the service-date fallback)',
      'Claim.billablePeriod.start',
      'required',
    );
  }

  const infoSequences = new Set();
  for (const info of claim.supportingInfo ?? []) {
    if (!Number.isInteger(info?.sequence) || info.sequence < 1) {
      bad('Claim.supportingInfo[].sequence must be a positive integer', 'Claim.supportingInfo');
    }
    if (infoSequences.has(info.sequence)) {
      bad(`Duplicate Claim.supportingInfo sequence ${info.sequence}`, 'Claim.supportingInfo');
    }
    infoSequences.add(info.sequence);
  }

  return claim;
}

function collectReferences(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectReferences(item, out);
    }
  } else if (isPlainObject(value)) {
    if (typeof value.reference === 'string') {
      out.push(value.reference);
    }
    for (const child of Object.values(value)) {
      collectReferences(child, out);
    }
  }
  return out;
}

function resolveInBundle(entries, reference) {
  const lower = reference.toLowerCase();
  for (const entry of entries) {
    if (typeof entry.fullUrl === 'string' && entry.fullUrl.toLowerCase() === lower) {
      return entry.resource;
    }
  }
  const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9-.]+)$/.exec(reference);
  if (!match) {
    return undefined;
  }
  return entries.find(
    (entry) =>
      entry.resource?.resourceType === match[1] && entry.resource?.id === match[2],
  )?.resource;
}

// Parse Claim.related entries down to update targets (the IG's ClaimUpdate
// pattern). A related entry is an update-targeting signal when its claim
// reference is `Claim/{id}` (naming a stored claim directly — the target need
// not be carried in the bundle) or a urn:uuid resolving to a Claim entry in
// the bundle. R4 allows Claim.related to point at other resource types
// (Coverage and friends); those are accepted and ignored — they are not
// targeting signals. Relationship codes are permissive and not validated.
// Returns the list of target ids named by the related entries.
function parseRelatedTargets(claim, entries) {
  if (claim.related === undefined) {
    return [];
  }
  if (!Array.isArray(claim.related)) {
    bad('Claim.related must be an array', 'Claim.related');
  }
  const targets = [];
  claim.related.forEach((entry, index) => {
    const expression = `Claim.related[${index}].claim`;
    if (
      !isPlainObject(entry) ||
      typeof entry.claim?.reference !== 'string' ||
      entry.claim.reference === ''
    ) {
      bad(`${expression} must be a Reference with a reference string`, expression, 'required');
    }
    const reference = entry.claim.reference;
    if (reference.startsWith('urn:uuid:')) {
      const target = resolveInBundle(entries, reference);
      if (!target || target.resourceType !== 'Claim') {
        bad(`${expression} must reference a Claim within the bundle`, expression, 'invariant');
      }
      if (typeof target.id !== 'string' || !ID_RE.test(target.id)) {
        bad(`The Claim referenced by ${expression} must carry a valid id`, expression);
      }
      targets.push(target.id);
      return;
    }
    const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9-.]+)$/.exec(reference);
    if (!match) {
      bad(
        `${expression} must be a FHIR reference (Claim/{id}, urn:uuid, or Type/id)`,
        expression,
      );
    }
    if (match[1] === 'Claim') {
      targets.push(match[2]);
    }
  });
  return targets;
}

// Validate a $submit bundle. Returns {claim, entries, isUpdate, targetId}.
// targetId is the stored claim an update targets (Claim.id form or the
// Claim.related form); undefined for new submissions.
export function validateSubmitBundle(body) {
  if (!isPlainObject(body)) {
    bad('Request body must be a JSON object', '$');
  }
  if (body.resourceType !== 'Bundle') {
    bad('Request body must be a Bundle', 'Bundle.resourceType', 'required');
  }
  if (body.type !== 'collection') {
    bad('PAS request bundles must have type "collection"', 'Bundle.type', 'required');
  }
  if (!Array.isArray(body.entry) || body.entry.length === 0) {
    bad('Bundle must contain at least one entry', 'Bundle.entry', 'required');
  }

  const fullUrls = new Set();
  const entries = body.entry.map((entry, index) => {
    const resource = validateEntry(entry, index);
    if (fullUrls.has(entry.fullUrl.toLowerCase())) {
      bad(`Duplicate fullUrl ${entry.fullUrl}`, `Bundle.entry[${index}].fullUrl`);
    }
    fullUrls.add(entry.fullUrl.toLowerCase());
    return { fullUrl: entry.fullUrl, resource };
  });

  const claimEntries = entries.filter((entry) => entry.resource.resourceType === 'Claim');
  if (claimEntries.length !== 1) {
    bad('Bundle must contain exactly one Claim', 'Bundle.entry', 'required');
  }
  const claim = claimEntries[0].resource;
  validateClaim(claim);

  // Every reference inside the Claim must resolve within the bundle — except
  // Claim.related, which names the STORED claim being updated and is parsed
  // separately below (a Claim/{id} related reference need not be carried in
  // the bundle itself).
  const { related: _related, ...claimWithoutRelated } = claim;
  for (const reference of collectReferences(claimWithoutRelated)) {
    if (!resolveInBundle(entries, reference)) {
      bad(`Reference ${reference} could not be resolved within the bundle`, 'Claim', 'invariant');
    }
  }

  // Update targeting (R4 shape): Claim.id — the form this example has always
  // accepted — OR a Claim.related entry naming the claim (the IG's
  // ClaimUpdate pattern). Both forms are accepted; when both are present
  // they must agree, and related entries may name exactly one target.
  const relatedTargets = parseRelatedTargets(claim, entries);
  const hasId = claim.id !== undefined;
  // The id shape itself is enforced by validateEntry for every resource, so
  // claim.id is either absent or a valid FHIR id at this point.
  if (hasId && relatedTargets.length > 0 && claim.id !== relatedTargets[0]) {
    bad(
      'Claim.id and Claim.related[].claim disagree about which claim to update',
      'Claim',
    );
  }
  if (new Set(relatedTargets).size > 1) {
    bad('Claim.related carries conflicting Claim targets; name exactly one', 'Claim.related');
  }

  const targetId = hasId ? claim.id : relatedTargets[0];
  const isUpdate = targetId !== undefined;
  if (isUpdate) {
    const cancelsRequest =
      getExtension(claim, EXTENSION_CERTIFICATION_TYPE)?.valueInteger === 3;
    const hasItemUpdate = (claim.item ?? []).some(
      (item) => hasExtension(item, EXTENSION_INFO_CHANGED) || hasExtension(item, EXTENSION_INFO_CANCELLED),
    );
    if (!cancelsRequest && !hasItemUpdate) {
      bad(
        'ClaimUpdate must carry certificationType=3 (cancel request), infoCancelled, or infoChanged',
        'Claim.extension',
        'required',
      );
    }
  }

  return { claim, entries, isUpdate, targetId };
}

// Validate a $inquiry bundle: one or more Claim entries, each with an id.
export function validateInquiryBundle(body) {
  if (!isPlainObject(body) || body.resourceType !== 'Bundle' || !Array.isArray(body.entry) || body.entry.length === 0) {
    throw new HttpError(400, 'Inquiry body must be a Bundle with at least one entry', {
      issueCode: 'required',
    });
  }
  const claims = body.entry
    .map((entry) => entry?.resource)
    .filter((resource) => resource?.resourceType === 'Claim');
  if (claims.length === 0) {
    throw new HttpError(400, 'Inquiry bundle must contain at least one Claim', {
      issueCode: 'required',
    });
  }
  for (const claim of claims) {
    if (typeof claim.id !== 'string' || !ID_RE.test(claim.id)) {
      throw new HttpError(400, 'Each inquired Claim must carry a valid id', {
        issueCode: 'required',
      });
    }
  }
  return claims;
}

export default { validateSubmitBundle, validateInquiryBundle };