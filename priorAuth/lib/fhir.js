// FHIR R4 helpers: ids, references, PAS extension builders, and reference
// resolution. Extension URLs follow the Da Vinci PAS IG naming; the values
// used in this example are simplified and documented in the README.

import { randomUUID } from 'node:crypto';

const PAS_BASE = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition';

export const EXTENSION_REVIEW_ACTION = `${PAS_BASE}/extension-reviewAction`;
// Nested inside extension-reviewAction: the X12 306 review action code.
export const EXTENSION_REVIEW_ACTION_CODE = `${PAS_BASE}/extension-reviewActionCode`;
// §spec-36/37: authorized-detail carrier on ClaimResponse.item/addItem
// (productOrServiceCode, modifier, unitPrice, quantity sub-extensions).
export const EXTENSION_ITEM_AUTHORIZED_DETAIL = `${PAS_BASE}/extension-itemAuthorizedDetail`;
export const EXTENSION_INFO_CHANGED = `${PAS_BASE}/extension-infoChanged`;
// §spec-69: the cancel marker is a MODIFIER extension — its IG URL is
// modifierextension-infoCancelled and it lives on modifierExtension.
export const EXTENSION_INFO_CANCELLED = `${PAS_BASE}/modifierextension-infoCancelled`;
export const EXTENSION_CERTIFICATION_TYPE = `${PAS_BASE}/extension-certificationType`;
export const EXTENSION_SERVICE_ITEM_REQUEST_TYPE = `${PAS_BASE}/extension-serviceItemRequestType`;
export const EXTENSION_ITEM_TRACE_NUMBER = `${PAS_BASE}/extension-itemTraceNumber`;
// FAM (§ainfo-4..7): the service-line number rides Task.input slices and
// CommunicationRequest payloads via this extension (valuePositiveInt).
export const EXTENSION_SERVICE_LINE_NUMBER = `${PAS_BASE}/extension-serviceLineNumber`;
// §spec-58: X12 transmission tracking on the Claim (ISA06 sender id and
// friends). Sub-extension URLs are the bare names the extension profile
// fixes (applicationSenderCode, interchangeSenderID, ...).
export const EXTENSION_TRANSMISSION_IDENTIFIERS = `${PAS_BASE}/extension-TransmissionIdentifiers`;
export const TRANSMISSION_INTERCHANGE_SENDER_ID = 'interchangeSenderID';

// Subscriptions (§spec-54..62). The PAS Subscription profile fixes
// Subscription.criteria to the topic's canonical URL; the org filter and
// the payload-content marker ride the R5-backport primitive extensions
// (`_criteria.extension` / `channel._payload.extension`).
export const PAS_SUBSCRIPTION_TOPIC =
  'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic';
export const BACKPORT_FILTER_CRITERIA =
  'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria';
export const BACKPORT_PAYLOAD_CONTENT =
  'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-payload-content';
// §spec-62: only full-resource subscriptions are supported (id-only is a
// v2.0.1 backport affordance this IG version does not offer).
export const SUBSCRIPTION_PAYLOAD_CONTENT = 'full-resource';
// Lifecycle codes a client may set; 'error' is server-set only.
export const SUBSCRIPTION_CLIENT_STATUSES = new Set(['requested', 'active', 'off']);

// X12 code systems backing PAS extension values. Terminology bindings are
// NOT validated at runtime (offline example — see conformance-matrix.md);
// only the value shapes are enforced.
export const X12_CERTIFICATION_TYPE_SYSTEM = 'https://codesystem.x12.org/005010/1322';
export const X12_REQUEST_TYPE_SYSTEM = 'https://codesystem.x12.org/005010/1525';
// §spec-43: the X12 278 Requested Service Type value set admits the
// data-absent-reason 'not-applicable' code — it means "no product or
// service code" (no filter), never a service code itself.
export const DATA_ABSENT_REASON_SYSTEM = 'http://terminology.hl7.org/CodeSystem/data-absent-reason';
export const DATA_ABSENT_NOT_APPLICABLE = 'not-applicable';
// §spec-36: X12 278 review action codes (2000B REVIEW-ACTION / TR3 list 306).
export const X12_REVIEW_ACTION_SYSTEM = 'https://codesystem.x12.org/005010/306';

// The example's simplified review decisions mapped to X12 306 codes. The
// `certified` flag decides whether an authorization number is emitted (only
// certified decisions carry one, per the IG's response examples).
export const REVIEW_ACTION_CODES = {
  approved: { code: 'A1', display: 'Certified in total', certified: true },
  denied: { code: 'A3', display: 'Not Certified', certified: false },
  pended: { code: 'A4', display: 'Pending', certified: false },
  modify: { code: 'A6', display: 'Modified', certified: true },
  cancelled: { code: 'C', display: 'Cancelled', certified: false },
};

// Resource types allowed inside a PAS request bundle (supporting information
// plus the resources the Claim references). Anything else is rejected.
export const ALLOWED_BUNDLE_RESOURCE_TYPES = new Set([
  'Claim',
  'ClaimResponse',
  'Patient',
  'Coverage',
  'Practitioner',
  'PractitionerRole',
  'Organization',
  'Location',
  'MedicationRequest',
  'DocumentReference',
  'QuestionnaireResponse',
  'Condition',
  'Encounter',
]);

// Clinical/supporting entries a $submit persists WITH the claim (its
// `state.attachments`), returned by $inquiry. Identity resources are
// deliberately absent: the store stays the truth for them, so a submission
// never copies Patient/Coverage/Organization/Practitioner records into a
// claim — references to them are canonicalized to store ids instead.
export const ATTACHMENT_RESOURCE_TYPES = new Set([
  'DocumentReference',
  'Condition',
  'QuestionnaireResponse',
  'MedicationRequest',
  'Encounter',
  'Location',
]);

export const IDENTITY_RESOURCE_TYPES = new Set([
  'Patient',
  'Coverage',
  'Organization',
  'Practitioner',
  'PractitionerRole',
]);

export function fhirId() {
  return randomUUID(); // valid FHIR id character set
}

// FHIR element-id production, minus the two dot-shapes that are never real
// resource ids in practice ('.' and '..'): those are path-traversal payloads,
// and letting them reach the store layer would surface as a 500 (the store
// rejects such keys) instead of a clean 404/400. Route guards and the patient
// search parameter use this; bundle-internal ids keep the plain FHIR regex.
const FHIR_ID_RE = /^[A-Za-z0-9-.]{1,64}$/;

export function isSafeId(value) {
  return typeof value === 'string' && FHIR_ID_RE.test(value) && value !== '.' && value !== '..';
}

export function nowIso() {
  return new Date().toISOString();
}

export function meta(versionId, lastUpdated = nowIso()) {
  return { versionId: String(versionId), lastUpdated };
}

export function reference(type, id) {
  return { reference: `${type}/${type === 'Patient' ? id : id}` };
}

// The IG's reviewAction shape (§spec-36 and the response examples): a
// reviewAction extension wrapping a `number` sub-extension (the authorization
// number, certified decisions only) and the nested reviewActionCode
// extension (X12 306 CodeableConcept).
export function reviewActionExtension(reviewCode, { number } = {}) {
  const action = REVIEW_ACTION_CODES[reviewCode];
  if (!action) {
    throw new Error(`Unknown review decision: ${reviewCode}`);
  }
  const extension = [];
  if (action.certified && number) {
    extension.push({ url: 'number', valueString: number });
  }
  extension.push({
    url: EXTENSION_REVIEW_ACTION_CODE,
    valueCodeableConcept: {
      coding: [{ system: X12_REVIEW_ACTION_SYSTEM, code: action.code, display: action.display }],
    },
  });
  return { url: EXTENSION_REVIEW_ACTION, extension };
}

// §spec-36/37: the itemAuthorizedDetail extension (authorized detail on
// ClaimResponse.addItem — productOrServiceCode/quantity/unitPrice/modifier).
export function itemAuthorizedDetailExtension({ productOrService, quantity, unitPrice } = {}) {
  const extension = [];
  if (productOrService) {
    extension.push({ url: 'productOrServiceCode', valueCodeableConcept: productOrService });
  }
  if (quantity !== undefined && quantity !== null) {
    extension.push({ url: 'quantity', valueQuantity: { value: quantity, unit: 'Units' } });
  }
  if (unitPrice) {
    extension.push({ url: 'unitPrice', valueMoney: unitPrice });
  }
  return { url: EXTENSION_ITEM_AUTHORIZED_DETAIL, extension };
}

export function infoChangedExtension() {
  return { url: EXTENSION_INFO_CHANGED, valueCode: 'changed' };
}

export function infoCancelledExtension() {
  return { url: EXTENSION_INFO_CANCELLED, valueBoolean: true };
}

// certificationType is a CodeableConcept coded from X12 1322 (I = Initial,
// 3 = Cancel, ...); the example stamps the code without the display.
export function certificationTypeExtension(code) {
  return {
    url: EXTENSION_CERTIFICATION_TYPE,
    valueCodeableConcept: {
      coding: [{ system: X12_CERTIFICATION_TYPE_SYSTEM, code: String(code) }],
    },
  };
}

// The certificationType codes present on an element's extension (empty when
// absent or malformed — callers treat that as "not set").
export function certificationTypeCodes(element) {
  const ext = getExtension(element, EXTENSION_CERTIFICATION_TYPE);
  return (ext?.valueCodeableConcept?.coding ?? [])
    .map((coding) => coding?.code)
    .filter((code) => typeof code === 'string');
}

export function hasExtension(element, url) {
  return Array.isArray(element?.extension) && element.extension.some((ext) => ext?.url === url);
}

export function hasModifierExtension(element, url) {
  return (
    Array.isArray(element?.modifierExtension) &&
    element.modifierExtension.some((ext) => ext?.url === url)
  );
}

export function getExtension(element, url) {
  return Array.isArray(element?.extension)
    ? element.extension.find((ext) => ext?.url === url)
    : undefined;
}

// §spec-58: the interchange sender id (X12 ISA06) a Claim carries on its
// TransmissionIdentifiers extension, or null when the claim omits the
// extension or the sub-extension. Claims without one never match
// org-identifier subscriptions (documented deviation).
export function interchangeSenderID(claim) {
  const ext = getExtension(claim, EXTENSION_TRANSMISSION_IDENTIFIERS);
  const sender = Array.isArray(ext?.extension)
    ? ext.extension.find((child) => child?.url === TRANSMISSION_INTERCHANGE_SENDER_ID)
    : undefined;
  return typeof sender?.valueString === 'string' && sender.valueString !== ''
    ? sender.valueString
    : null;
}

export function reviewActionCode(element) {
  const ext = getExtension(element, EXTENSION_REVIEW_ACTION);
  const actionExt = Array.isArray(ext?.extension)
    ? ext.extension.find((child) => child?.url === EXTENSION_REVIEW_ACTION_CODE)
    : undefined;
  const coding = actionExt?.valueCodeableConcept?.coding?.[0];
  return typeof coding?.code === 'string' ? coding.code : undefined;
}

// Resolve a FHIR reference against a bundle's entries. Supports urn:uuid
// fullUrls (the PAS convention) and plain ResourceType/id references.
export function resolveReference(entries, ref) {
  if (!ref || typeof ref !== 'string') {
    return undefined;
  }
  if (ref.startsWith('urn:uuid:')) {
    const target = ref.toLowerCase();
    return entries.find(
      (entry) => typeof entry.fullUrl === 'string' && entry.fullUrl.toLowerCase() === target,
    )?.resource;
  }
  const match = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9._-]+)$/.exec(ref);
  if (!match) {
    return undefined;
  }
  return entries.find(
    (entry) => entry.resource?.resourceType === match[1] && entry.resource?.id === match[2],
  )?.resource;
}

// Deep-walk a value and rewrite every Reference's reference string through
// mapRef, in place. Used to canonicalize request-scoped urn:uuid references
// into durable Type/id references before a resource is persisted; mapRef
// returning a non-string leaves the reference untouched.
export function mapReferences(value, mapRef) {
  if (Array.isArray(value)) {
    for (const item of value) {
      mapReferences(item, mapRef);
    }
  } else if (value !== null && typeof value === 'object') {
    if (typeof value.reference === 'string') {
      const mapped = mapRef(value.reference);
      if (typeof mapped === 'string' && mapped !== '') {
        value.reference = mapped;
      }
    }
    for (const child of Object.values(value)) {
      mapReferences(child, mapRef);
    }
  }
  return value;
}

// Optimistic concurrency (FHIR conditional operations). Reads expose an ETag
// built from meta.versionId; writes that modify an existing resource accept
// an optional If-Match header carrying it. A mismatch is a 412.
export function etagFor(resource) {
  return `W/"${resource?.meta?.versionId ?? '1'}"`;
}

// True when the request carries no If-Match (optional semantics: without the
// header the write proceeds last-write-wins) or when any of its candidates
// matches the resource's current version. Candidates may be weak (W/"1"),
// quoted ("1"), bare (1), or the exists-token "*".
export function ifMatchMatches(header, resource) {
  if (typeof header !== 'string' || header.trim() === '') {
    return true;
  }
  const current = String(resource?.meta?.versionId ?? '1');
  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some((candidate) => {
      if (candidate === '*') {
        return true;
      }
      const quoted = /^W\/"([^"]+)"$/.exec(candidate) ?? /^"([^"]+)"$/.exec(candidate);
      return quoted ? quoted[1] === current : candidate === current;
    });
}

export default {
  EXTENSION_REVIEW_ACTION,
  EXTENSION_REVIEW_ACTION_CODE,
  EXTENSION_ITEM_AUTHORIZED_DETAIL,
  EXTENSION_INFO_CHANGED,
  EXTENSION_INFO_CANCELLED,
  EXTENSION_CERTIFICATION_TYPE,
  EXTENSION_SERVICE_ITEM_REQUEST_TYPE,
  EXTENSION_ITEM_TRACE_NUMBER,
  EXTENSION_SERVICE_LINE_NUMBER,
  X12_CERTIFICATION_TYPE_SYSTEM,
  X12_REQUEST_TYPE_SYSTEM,
  X12_REVIEW_ACTION_SYSTEM,
  DATA_ABSENT_REASON_SYSTEM,
  DATA_ABSENT_NOT_APPLICABLE,
  REVIEW_ACTION_CODES,
  ALLOWED_BUNDLE_RESOURCE_TYPES,
  ATTACHMENT_RESOURCE_TYPES,
  IDENTITY_RESOURCE_TYPES,
  fhirId,
  isSafeId,
  nowIso,
  meta,
  reference,
  reviewActionExtension,
  itemAuthorizedDetailExtension,
  infoChangedExtension,
  infoCancelledExtension,
  certificationTypeExtension,
  certificationTypeCodes,
  hasExtension,
  hasModifierExtension,
  getExtension,
  reviewActionCode,
  resolveReference,
  mapReferences,
  etagFor,
  ifMatchMatches,
};
