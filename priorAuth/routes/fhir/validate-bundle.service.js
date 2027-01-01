// Structural + profile validation of PAS request bundles ($submit / $inquiry).
//
// Rules follow the Da Vinci PAS IG v2.2.1 request-bundle expectations (rule
// ids §spec-NN refer to conformance-matrix.md); simplifications for the
// example are documented in README:
//   - Bundle type must be "collection"; JSON encoding only (§spec-11);
//   - every entry needs a unique urn:uuid: fullUrl (§spec-16, stricter) and
//     a whitelisted resourceType (unknown resource *types* are rejected);
//   - the first entry is the Claim (§spec-12) and complies with the PAS
//     profile-claim / profile-claim-update required elements (§spec-23):
//     TRN identifier 1..2, focal insurance, per-item category + location +
//     serviceItemRequestType/certificationType extensions, supportingInfo
//     categories, unique sequences;
//   - each unique resource instance appears at most once (§spec-14);
//   - full transitive reference traversal: every reference from every entry
//     resolves within the bundle, and every entry is reachable from the
//     Claim (§spec-13/18/67); attachment-type entries must be declared via
//     Claim.supportingInfo.valueReference (§spec-20);
//   - PAS extension shapes are enforced and unknown modifierExtensions are
//     rejected (§spec-25/69/70/72);
//   - ClaimUpdate flows (Claim.id present, or a Claim.related entry naming
//     the target claim) must carry at least one update extension:
//     certificationType=3 (cancel request), infoCancelled, or infoChanged;
//     the related form must include the target Claim in the bundle
//     (§spec-65 — the Claim.id form names the target by id alone, a
//     documented example simplification).
//
// Terminology bindings (X12 value sets) are NOT validated: they are not
// expandable offline and the example ships no terminology service
// (documented deviation). Value SHAPES are enforced.

import { HttpError } from '../../lib/errors.js';
import {
  ALLOWED_BUNDLE_RESOURCE_TYPES,
  ATTACHMENT_RESOURCE_TYPES,
  EXTENSION_CERTIFICATION_TYPE,
  EXTENSION_INFO_CANCELLED,
  EXTENSION_INFO_CHANGED,
  EXTENSION_ITEM_TRACE_NUMBER,
  EXTENSION_SERVICE_ITEM_REQUEST_TYPE,
  certificationTypeCodes,
  hasExtension,
  hasModifierExtension,
} from './fhir.service.js';

const ID_RE = /^[A-Za-z0-9-.]{1,64}$/;
const FULLURL_RE = /^urn:uuid:[0-9a-fA-F-]{36}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
// PASInformationChangeMode (§spec-72): added/modified/cancelled deltas all
// use "changed"; the value set also admits "added".
const INFO_CHANGED_CODES = new Set(['changed', 'added']);
// §spec-25: the PAS IG defines exactly one modifier extension for claims.
const KNOWN_MODIFIER_EXTENSIONS = new Set([EXTENSION_INFO_CANCELLED]);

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

// --- extension shapes (§spec-25/69/70/72) ---------------------------------

function validateExtensionShape(ext, expression) {
  switch (ext.url) {
    case EXTENSION_INFO_CHANGED:
      if (!INFO_CHANGED_CODES.has(ext.valueCode)) {
        bad(
          'infoChanged valueCode must be "changed" or "added" (PAS §spec-72)',
          expression,
        );
      }
      break;
    case EXTENSION_INFO_CANCELLED:
      if (ext.valueBoolean !== true) {
        bad('infoCancelled must have valueBoolean true (PAS §spec-69)', expression);
      }
      break;
    case EXTENSION_CERTIFICATION_TYPE:
    case EXTENSION_SERVICE_ITEM_REQUEST_TYPE:
      // CodeableConcept (X12 1322 / X12 1525); codes are not terminology-
      // validated offline — shape only.
      requireCodeableConcept(
        ext.valueCodeableConcept,
        `${ext.url.split('/').pop()} value`,
        expression,
      );
      break;
    case EXTENSION_ITEM_TRACE_NUMBER:
      if (
        !isPlainObject(ext.valueIdentifier) ||
        typeof ext.valueIdentifier.system !== 'string' ||
        typeof ext.valueIdentifier.value !== 'string'
      ) {
        bad('itemTraceNumber must be an Identifier with system and value', expression);
      }
      break;
    default:
      // Unknown non-modifier extensions are ignored (§spec-25).
      break;
  }
}

function validateExtensions(element, expression) {
  if (element.extension !== undefined && !Array.isArray(element.extension)) {
    bad(`${expression}.extension must be an array`, expression);
  }
  for (const ext of element.extension ?? []) {
    if (!isPlainObject(ext) || typeof ext.url !== 'string') {
      bad(`${expression}.extension entries must have a url`, expression);
    }
    if (ext.url === EXTENSION_INFO_CANCELLED) {
      bad(
        'infoCancelled is a modifier extension: place it in modifierExtension (PAS §spec-69)',
        expression,
      );
    }
    validateExtensionShape(ext, `${expression}.extension`);
  }
  if (element.modifierExtension !== undefined && !Array.isArray(element.modifierExtension)) {
    bad(`${expression}.modifierExtension must be an array`, expression);
  }
  for (const ext of element.modifierExtension ?? []) {
    if (!isPlainObject(ext) || typeof ext.url !== 'string') {
      bad(`${expression}.modifierExtension entries must have a url`, expression);
    }
    if (!KNOWN_MODIFIER_EXTENSIONS.has(ext.url)) {
      bad(
        `Unsupported modifierExtension ${ext.url} — the PAS IG defines only modifierextension-infoCancelled (§spec-25)`,
        expression,
      );
    }
    validateExtensionShape(ext, `${expression}.modifierExtension`);
  }
}

// --- entries (§spec-12/14/16) ----------------------------------------------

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

// --- the Claim (profile-claim / profile-claim-update, §spec-12/23) ---------

function validateIdentifier(claim) {
  if (
    !Array.isArray(claim.identifier) ||
    claim.identifier.length < 1 ||
    claim.identifier.length > 2
  ) {
    bad('Claim must carry 1-2 identifiers (the TRN; PAS profile-claim)', 'Claim.identifier', 'required');
  }
  claim.identifier.forEach((identifier, index) => {
    const expression = `Claim.identifier[${index}]`;
    if (!isPlainObject(identifier)) {
      bad(`${expression} must be an Identifier`, expression);
    }
    requireString(identifier.system, 'Claim.identifier[].system', `${expression}.system`);
    requireString(identifier.value, 'Claim.identifier[].value', `${expression}.value`);
  });
}

function validateInsurance(claim) {
  if (!Array.isArray(claim.insurance) || claim.insurance.length === 0) {
    bad('Claim.insurance must contain at least one coverage', 'Claim.insurance', 'required');
  }
  claim.insurance.forEach((insurance, index) => {
    const expression = `Claim.insurance[${index}]`;
    if (!Number.isInteger(insurance?.sequence) || insurance.sequence < 1) {
      bad('Claim.insurance[].sequence must be a positive integer', `${expression}.sequence`);
    }
    if (typeof insurance?.focal !== 'boolean') {
      bad(
        'Claim.insurance[].focal must be declared (exactly one coverage is focal)',
        `${expression}.focal`,
      );
    }
    requireReference(insurance?.coverage, 'Claim.insurance[].coverage', `${expression}.coverage`);
  });
  if (claim.insurance.filter((insurance) => insurance.focal === true).length !== 1) {
    bad('Exactly one Claim.insurance entry must be focal', 'Claim.insurance', 'invariant');
  }
}

function validateItem(item, index) {
  const expression = `Claim.item[${index}]`;
  requireCodeableConcept(item?.productOrService, 'Claim.item[].productOrService', `${expression}.productOrService`);
  requireCodeableConcept(item?.category, 'Claim.item[].category', `${expression}.category`);
  // location[x]: exactly one of the CodeableConcept / Reference choices.
  const hasLocationCode = item.locationCodeableConcept !== undefined;
  const hasLocationRef = item.locationReference !== undefined;
  if (hasLocationCode === hasLocationRef) {
    bad(
      'Claim.item must carry exactly one of locationCodeableConcept or locationReference',
      expression,
    );
  }
  if (hasLocationCode) {
    requireCodeableConcept(
      item.locationCodeableConcept,
      'Claim.item[].locationCodeableConcept',
      `${expression}.locationCodeableConcept`,
    );
  } else {
    requireReference(item.locationReference, 'Claim.item[].locationReference', `${expression}.locationReference`);
  }
  if (
    item.servicedDate !== undefined &&
    (typeof item.servicedDate !== 'string' || !DATE_RE.test(item.servicedDate))
  ) {
    bad('Claim.item[].servicedDate must be a valid FHIR date', `${expression}.servicedDate`);
  }
  if (item.servicedPeriod !== undefined) {
    if (!isPlainObject(item.servicedPeriod) || !DATE_RE.test(item.servicedPeriod.start ?? '')) {
      bad(
        'Claim.item[].servicedPeriod must be a Period with a start date',
        `${expression}.servicedPeriod`,
      );
    }
  }
  // The PAS item profile requires both extensions on every service line
  // (profile-claim / profile-claim-update: item.extension min 2).
  const extensions = Array.isArray(item.extension) ? item.extension : [];
  if (!extensions.some((ext) => ext?.url === EXTENSION_SERVICE_ITEM_REQUEST_TYPE)) {
    bad(
      'Claim.item must carry the serviceItemRequestType extension (PAS profile)',
      expression,
      'required',
    );
  }
  if (!extensions.some((ext) => ext?.url === EXTENSION_CERTIFICATION_TYPE)) {
    bad('Claim.item must carry the certificationType extension (PAS profile)', expression, 'required');
  }
  validateExtensions(item, expression);
}

function validateSupportingInfo(claim) {
  const infos = claim.supportingInfo ?? [];
  // Pass 1: sequence structure (positive, unique) for every entry before any
  // element checks, so sequence diagnostics win over element shapes.
  const infoSequences = new Set();
  for (const info of infos) {
    if (!Number.isInteger(info?.sequence) || info.sequence < 1) {
      bad('Claim.supportingInfo[].sequence must be a positive integer', 'Claim.supportingInfo');
    }
    if (infoSequences.has(info.sequence)) {
      bad(`Duplicate Claim.supportingInfo sequence ${info.sequence}`, 'Claim.supportingInfo');
    }
    infoSequences.add(info.sequence);
  }
  // Pass 2: the profile-required elements (category, valueReference, shapes).
  for (const [index, info] of infos.entries()) {
    requireCodeableConcept(info?.category, 'Claim.supportingInfo[].category', `Claim.supportingInfo[${index}].category`);
    if (info.valueReference !== undefined) {
      requireReference(info.valueReference, 'Claim.supportingInfo[].valueReference', `Claim.supportingInfo[${index}].valueReference`);
    }
    validateExtensions(info, `Claim.supportingInfo[${index}]`);
  }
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

  validateIdentifier(claim);
  validateInsurance(claim);

  // conf-14: billablePeriod is OPTIONAL in the PAS profiles (base R4 min 0)
  // — omitting it is never a 4xx. When present it is the service-date
  // fallback for items without their own dates (documented simplification);
  // its bounds are validated only when the element (or a bound) is there.
  if (claim.billablePeriod !== undefined) {
    if (!isPlainObject(claim.billablePeriod)) {
      bad('Claim.billablePeriod must be a Period', 'Claim.billablePeriod', 'structure');
    } else {
      if (claim.billablePeriod.start !== undefined && !DATE_RE.test(claim.billablePeriod.start)) {
        bad(
          'Claim.billablePeriod.start must be a valid FHIR date',
          'Claim.billablePeriod.start',
        );
      }
      if (claim.billablePeriod.end !== undefined && !DATE_RE.test(claim.billablePeriod.end)) {
        bad('Claim.billablePeriod.end must be a valid FHIR date', 'Claim.billablePeriod.end');
      }
    }
  }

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
    validateItem(item, index);
  });

  validateSupportingInfo(claim);
  validateExtensions(claim, 'Claim');

  return claim;
}

// --- reference graph (§spec-13/18/20/65/67) --------------------------------

// Collect every Reference.reference string anywhere in a resource (arrays
// and nested objects alike). Exported for the response echo builder
// (20-claim.js), which walks the same reference graph as the validator.
export function collectReferences(value, out = []) {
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

function buildBundleIndex(entries) {
  const byFullUrl = new Map();
  const byTypeId = new Map();
  for (const entry of entries) {
    byFullUrl.set(entry.fullUrl.toLowerCase(), entry);
    if (typeof entry.resource.id === 'string') {
      const key = `${entry.resource.resourceType}/${entry.resource.id}`;
      if (!byTypeId.has(key)) {
        byTypeId.set(key, entry);
      }
    }
  }
  const resolveEntry = (reference) => {
    if (typeof reference !== 'string') {
      return undefined;
    }
    const byUrl = byFullUrl.get(reference.toLowerCase());
    if (byUrl) {
      return byUrl;
    }
    const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9-.]+)$/.exec(reference);
    return match ? byTypeId.get(`${match[1]}/${match[2]}`) : undefined;
  };
  return { resolveEntry };
}


// §spec-13/18/67: traverse every reference from the Claim through the bundle
// transitively; every reference must resolve. Returns the visited entries.
function traverseReferences(entries, startEntry, resolveEntry) {
  const visited = new Set();
  const queue = [startEntry];
  while (queue.length > 0) {
    const entry = queue.pop();
    if (visited.has(entry)) {
      continue;
    }
    visited.add(entry);
    for (const reference of collectReferences(entry.resource)) {
      const target = resolveEntry(reference);
      if (!target) {
        bad(
          `Reference ${reference} could not be resolved within the bundle (PAS §spec-13)`,
          'Bundle',
          'invariant',
        );
      }
      queue.push(target);
    }
  }
  return visited;
}

// Parse Claim.related entries down to update targets (the IG's ClaimUpdate
// pattern). A related entry is an update-targeting signal when its claim
// reference resolves to a Claim within the bundle — the urn:uuid form or the
// Claim/{id} form (§spec-65: the updated Claim is INCLUDED in the bundle;
// the payload Claim naming its own id resolves to itself). R4 allows
// Claim.related to point at other resource types (Coverage and friends);
// those are accepted and ignored — they are not targeting signals.
// Relationship codes are permissive and not validated.
// Returns the list of target ids named by the related entries.
function parseRelatedTargets(claim, entries) {
  if (claim.related === undefined) {
    return [];
  }
  if (!Array.isArray(claim.related)) {
    bad('Claim.related must be an array', 'Claim.related');
  }
  const { resolveEntry } = buildBundleIndex(entries);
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
      const target = resolveEntry(reference)?.resource;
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
      const target = resolveEntry(reference)?.resource;
      if (!target) {
        bad(
          `${expression} must reference a Claim included in the bundle (PAS §spec-65)`,
          expression,
          'invariant',
        );
      }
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
  const typeIds = new Set();
  const entries = body.entry.map((entry, index) => {
    const resource = validateEntry(entry, index);
    if (fullUrls.has(entry.fullUrl.toLowerCase())) {
      bad(`Duplicate fullUrl ${entry.fullUrl}`, `Bundle.entry[${index}].fullUrl`);
    }
    fullUrls.add(entry.fullUrl.toLowerCase());
    // §spec-14: each unique resource instance appears at most once — the
    // same Type/id under a second fullUrl is the same resource twice.
    // Claims are exempt: an update bundle legitimately carries the update
    // payload AND its echoed target, which in this example's Claim.id form
    // share the target id. The Claim-specific checks below (at most two
    // Claims, the echo must BE the target, an update target is required)
    // police that shape instead.
    if (typeof resource.id === 'string' && resource.resourceType !== 'Claim') {
      const key = `${resource.resourceType}/${resource.id}`;
      if (typeIds.has(key)) {
        bad(
          `Resource ${key} appears more than once in the bundle (PAS §spec-14)`,
          `Bundle.entry[${index}].resource.id`,
        );
      }
      typeIds.add(key);
    }
    return { fullUrl: entry.fullUrl, resource };
  });

  // §spec-12: the first entry is the Claim.
  if (entries[0].resource.resourceType !== 'Claim') {
    bad('The first Bundle entry must be the Claim (PAS §spec-12)', 'Bundle.entry[0]', 'required');
  }

  const claimEntries = entries.filter((entry) => entry.resource.resourceType === 'Claim');
  const claim = claimEntries[0].resource;

  // Update targeting (R4 shape): Claim.id — the form this example has always
  // accepted — OR a Claim.related entry naming the claim (the IG's
  // ClaimUpdate pattern). Both forms are accepted; when both are present
  // they must agree. Duplicate related entries naming the SAME target are
  // tolerated (documented deviation: profile-claim-update caps related at 1).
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

  if (claimEntries.length > 2) {
    bad(
      'A PAS bundle carries at most two Claims (the submission and its update target)',
      'Bundle.entry',
      'required',
    );
  }

  // An update bundle may carry the target Claim as a second entry (the IG
  // shape, §spec-65/67). It must BE the target; its content is validated for
  // identity only — the stored copy is the authoritative, already-validated
  // resource (documented deviation from §spec-23 for echoed targets).
  if (claimEntries.length === 2) {
    if (!isUpdate) {
      bad('Two Claims require an update target (Claim.id or Claim.related)', 'Bundle.entry', 'required');
    }
    if (claimEntries[1].resource.id !== targetId) {
      bad('The second Claim entry must be the claim being updated', 'Bundle.entry[1]', 'invariant');
    }
  }

  validateClaim(claim);

  if (isUpdate) {
    // Whole-request cancel: certificationType code 3 (Cancel) in the claim's
    // own extension element (IG update section). Item-level cancel marks the
    // item's modifierExtension with infoCancelled (§spec-69).
    const cancelsRequest = certificationTypeCodes(claim).includes('3');
    const hasItemUpdate = (claim.item ?? []).some(
      (item) =>
        hasExtension(item, EXTENSION_INFO_CHANGED) ||
        hasModifierExtension(item, EXTENSION_INFO_CANCELLED),
    );
    if (!cancelsRequest && !hasItemUpdate) {
      bad(
        'ClaimUpdate must carry certificationType=3 (cancel request), infoCancelled, or infoChanged',
        'Claim.extension',
        'required',
      );
    }
  }

  // Reference graph: full traversal + supportingInfo declarations
  // (§spec-13/18/20/67). Every reference must resolve in-bundle; every
  // attachment-type entry must be declared (an unreferenced attachment is
  // rejected by the declaration check below). Unreferenced IDENTITY entries
  // are tolerated, not copied — the store stays the truth — and rejecting
  // them would mask the more specific route-level diagnostics (wrong
  // reference type, unknown practitioner) that users need.
  const { resolveEntry } = buildBundleIndex(entries);
  traverseReferences(entries, entries[0], resolveEntry);
  const declared = new Set();
  for (const info of claim.supportingInfo ?? []) {
    const target = resolveEntry(info.valueReference?.reference);
    if (target) {
      declared.add(target);
    }
  }
  for (const entry of entries) {
    if (
      ATTACHMENT_RESOURCE_TYPES.has(entry.resource.resourceType) &&
      !declared.has(entry)
    ) {
      bad(
        `The ${entry.resource.resourceType} entry must be declared in Claim.supportingInfo[].valueReference (PAS §spec-20)`,
        'Bundle.entry',
        'invariant',
      );
    }
  }

  return { claim, entries, isUpdate, targetId };
}

// Validate a $inquiry bundle: one or more Claim entries, each addressed
// either by id (direct) or by TRN identifier (§spec-47/48 — resolved by
// scanning the store). Returns the Claim ENTRIES (not just resources): the
// response echoes each entitled Claim under the fullUrl its request entry
// used (§spec-33).
export function validateInquiryBundle(body) {
  if (!isPlainObject(body) || body.resourceType !== 'Bundle' || !Array.isArray(body.entry) || body.entry.length === 0) {
    throw new HttpError(400, 'Inquiry body must be a Bundle with at least one entry', {
      issueCode: 'required',
    });
  }
  const entries = body.entry.filter((entry) => entry?.resource?.resourceType === 'Claim');
  if (entries.length === 0) {
    throw new HttpError(400, 'Inquiry bundle must contain at least one Claim', {
      issueCode: 'required',
    });
  }
  for (const entry of entries) {
    const claim = entry.resource;
    const hasId = typeof claim.id === 'string' && ID_RE.test(claim.id);
    const hasTrn = (claim.identifier ?? []).some(
      (identifier) =>
        typeof identifier?.system === 'string' && typeof identifier?.value === 'string',
    );
    if (!hasId && !hasTrn) {
      throw new HttpError(400, 'Each inquired Claim must carry a valid id or a TRN identifier', {
        issueCode: 'required',
      });
    }
    // §spec-53: a TRN-form inquiry must state the patient — the member id
    // is the access-control anchor when the server resolves by TRN. The
    // id form addresses the stored claim directly; role-based entitlement
    // (member/provider-office/payer) governs that path instead.
    if (!hasId && typeof claim.patient?.reference !== 'string') {
      throw new HttpError(400, 'Inquiry by TRN identifier must reference a Patient', {
        issueCode: 'required',
      });
    }
    // §spec-43: item.productOrService carries the requested-service filter.
    // Shape-check it when present; a missing item list means no filter.
    if (claim.item !== undefined && !Array.isArray(claim.item)) {
      throw new HttpError(400, 'Inquiry Claim.item must be an array', { issueCode: 'structure' });
    }
    for (const [index, item] of (claim.item ?? []).entries()) {
      if (!isPlainObject(item)) {
        throw new HttpError(400, `Inquiry Claim.item[${index}] must be an object`, {
          issueCode: 'structure',
        });
      }
      const product = item.productOrService;
      if (product === undefined) {
        continue;
      }
      if (!isPlainObject(product)) {
        throw new HttpError(
          400,
          `Inquiry Claim.item[${index}].productOrService must be a CodeableConcept`,
          { issueCode: 'structure' },
        );
      }
      if (product.coding !== undefined && !Array.isArray(product.coding)) {
        throw new HttpError(
          400,
          `Inquiry Claim.item[${index}].productOrService.coding must be an array`,
          { issueCode: 'structure' },
        );
      }
      for (const coding of product.coding ?? []) {
        if (
          !isPlainObject(coding) ||
          typeof coding.system !== 'string' ||
          typeof coding.code !== 'string'
        ) {
          throw new HttpError(
            400,
            `Inquiry Claim.item[${index}].productOrService.coding must carry string system and code`,
            { issueCode: 'structure' },
          );
        }
      }
    }
  }
  return entries;
}

export default { validateSubmitBundle, validateInquiryBundle, collectReferences };
