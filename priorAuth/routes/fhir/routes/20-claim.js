// Claim resource: $submit (new request + ClaimUpdate cancel/modify),
// $inquiry (right-to-know), patient search, and read.
//
// Every mutation re-verifies the full identity chain against the store:
//   token practitioner == claim provider; member identifier -> member;
//   insurer -> payer organization; member pay span active over every
//   service date; service code is a product of the resolved plan; office
//   participates in the resolved plan. Claims are hints; the store is truth.
//
// ClaimUpdates are bound to the STORED claim, not the bundle's asserted
// context: the update bundle's patient/insurer must equal the stored claim's,
// and changed items are re-validated against the stored member/plan. A
// bundle that validates for member M1 can therefore never mutate M2's claim.

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { publicBaseUrl, suppressionContact } from '../../../lib/config.js';
import {
  ATTACHMENT_RESOURCE_TYPES,
  DATA_ABSENT_NOT_APPLICABLE,
  DATA_ABSENT_REASON_SYSTEM,
  EXTENSION_INFO_CANCELLED,
  EXTENSION_INFO_CHANGED,
  certificationTypeCodes,
  etagFor,
  fhirId,
  hasExtension,
  hasModifierExtension,
  ifMatchMatches,
  interchangeSenderID,
  isSafeId,
  mapReferences,
  meta,
  nowIso,
  resolveReference,
} from '../fhir.service.js';
import { HttpError } from '../../../lib/errors.js';
import {
  REVIEW_CANCELLED,
  REVIEW_DENIED,
  REVIEW_PENDED,
  applyItemDecision,
  bumpVersion,
  buildPendedClaimResponse,
  cancelClaimResponse,
  inquiryResponseBundle,
  pasResponseBundle,
  searchBundle,
  suppressedOutcome,
} from '../pas.service.js';
import {
  collectReferences,
  validateInquiryBundle,
  validateSubmitBundle,
} from '../validate-bundle.service.js';
import {
  buildNextLink,
  matchesCreatedFilter,
  parseCreatedParam,
  parseInsurerParam,
  parsePagination,
} from '../search-params.service.js';
import { notifyClaimResponseUpdate } from '../notify.service.js';

const NPI_SYSTEM = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-npi';

const router = Router();

// Resolve the bundle Patient to a member by (system, value) pairs: a member
// id is only meaningful together with its issuing system.
async function findPatientMember(patientResource, plugins) {
  const { identity } = plugins;
  for (const identifier of patientResource?.identifier ?? []) {
    const member = await identity.findMemberByMemberId(identifier?.system, identifier?.value);
    if (member) {
      return member;
    }
  }
  return undefined;
}

async function resolvePractitionerResource(resource, plugins) {
  const { identity, store } = plugins;
  if (!resource || resource.resourceType !== 'Practitioner') {
    return undefined;
  }
  const byId = await identity.getPractitioner(resource.id);
  if (byId) {
    return byId;
  }
  // Fall back to NPI lookup when the client used the NPI as the id.
  const identifiers = resource.identifier ?? [];
  const npi =
    identifiers.find((identifier) => identifier?.system === NPI_SYSTEM)?.value ??
    identifiers[0]?.value;
  const all = await store.list('providers');
  return all.find((practitioner) => practitioner.npi === npi);
}

// Service dates for one item: servicedDate, else servicedPeriod bounds.
function itemServiceDates(item) {
  const dates = [];
  if (typeof item.servicedDate === 'string') {
    dates.push(item.servicedDate);
  } else if (item.servicedPeriod?.start) {
    dates.push(item.servicedPeriod.start);
    if (item.servicedPeriod.end) {
      dates.push(item.servicedPeriod.end);
    }
  }
  return dates;
}

// All service dates for a claim: per-item dates when present, else the
// billablePeriod fallback (documented simplification). billablePeriod is
// OPTIONAL (conf-14) — a claim without any dates simply carries no service
// dates, and the date-based checks skip it.
function collectServiceDates(claim) {
  const dates = new Set();
  const billableStart =
    typeof claim.billablePeriod?.start === 'string' ? claim.billablePeriod.start : null;
  const billableEnd =
    typeof claim.billablePeriod?.end === 'string' ? claim.billablePeriod.end : null;
  for (const item of claim.item) {
    const itemDates = itemServiceDates(item);
    if (itemDates.length > 0) {
      for (const date of itemDates) {
        dates.add(date);
      }
    } else {
      if (billableStart !== null) {
        dates.add(billableStart);
      }
      if (billableEnd !== null) {
        dates.add(billableEnd);
      }
    }
  }
  return [...dates].sort();
}

function parsePatientParam(value) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'patient search parameter must be a string');
  }
  const id = value.startsWith('Patient/') ? value.slice('Patient/'.length) : value;
  if (id.includes('/')) {
    throw new HttpError(400, 'patient search parameter must reference a Patient');
  }
  // Traversal shapes ('..', '.', separators, NUL, over-length) are rejected
  // here rather than falling through to an empty result set or a 500.
  if (!isSafeId(id)) {
    throw new HttpError(400, 'patient search parameter must be a valid FHIR id');
  }
  return id;
}

// Per-item product + coverage check, then office participation in the plan
// over all service dates. Shared by new submissions (plan resolved from the
// bundle's member/payer) and ClaimUpdates (the stored claim's plan): items
// are always validated against current store state, never against the
// bundle's asserted context alone.
async function validateItemsAgainstPlan(memberId, plan, officeId, claim, plugins) {
  const { identity } = plugins;
  for (const item of claim.item) {
    const coding = item.productOrService?.coding?.[0];
    const product = await identity.findProductByServiceCode(plan.id, coding?.code);
    if (!product) {
      throw new HttpError(
        400,
        `Service code ${coding?.code ?? '?'} is not a product of the resolved plan`,
        { issueCode: 'invariant' },
      );
    }
    // Date-based coverage check: the item's own dates, else the claim's
    // billablePeriod start. conf-14: a claim with no dates anywhere skips
    // the date checks entirely (omitting an optional element is never a 4xx).
    const itemDates = itemServiceDates(item);
    const fallbackDates =
      typeof claim.billablePeriod?.start === 'string' ? [claim.billablePeriod.start] : [];
    for (const date of itemDates.length > 0 ? itemDates : fallbackDates) {
      const span = await identity.resolvePaySpanForProduct(memberId, plan.id, date, product.id);
      if (!span) {
        throw new HttpError(
          400,
          `No active coverage for service code ${coding?.code} on ${date}`,
          { issueCode: 'invariant' },
        );
      }
    }
  }

  for (const date of collectServiceDates(claim)) {
    if (!(await identity.getActiveParticipation(officeId, plan.id, date))) {
      throw new HttpError(
        400,
        'Your office does not have an active participation with the resolved plan for the service dates',
        { issueCode: 'invariant' },
      );
    }
  }
}

// Resolve member, payer org, practitioner, plan, and per-date coverage.
// Throws HttpError(400/403) with client-safe diagnostics on any failure.
async function resolveClaimContext(auth, claim, entries, plugins) {
  const { identity } = plugins;
  const patientResource = resolveReference(entries, claim.patient?.reference);
  const insurerResource = resolveReference(entries, claim.insurer?.reference);
  const providerResource = resolveReference(entries, claim.provider?.reference);
  if (!patientResource || patientResource.resourceType !== 'Patient') {
    throw new HttpError(400, 'Claim.patient must reference a Patient resource in the bundle', {
      issueCode: 'invariant',
    });
  }
  if (!insurerResource || insurerResource.resourceType !== 'Organization') {
    throw new HttpError(400, 'Claim.insurer must reference an Organization resource in the bundle', {
      issueCode: 'invariant',
    });
  }

  const member = await findPatientMember(patientResource, plugins);
  if (!member) {
    throw new HttpError(400, 'Patient identifier does not match a known member', {
      issueCode: 'invariant',
    });
  }

  const payerOrg = await identity.getOrganization(insurerResource.id);
  if (!payerOrg || payerOrg.kind !== 'payer') {
    throw new HttpError(400, 'Claim.insurer must reference a payer organization', {
      issueCode: 'invariant',
    });
  }
  if (!identity.memberHasPayerSlice(member, payerOrg.id)) {
    throw new HttpError(400, 'Patient has no member identifier for this insurer', {
      issueCode: 'invariant',
    });
  }

  const practitioner = await resolvePractitionerResource(providerResource, plugins);
  if (!practitioner) {
    throw new HttpError(400, 'Claim.provider does not match a known practitioner', {
      issueCode: 'invariant',
    });
  }
  if (practitioner.id !== auth.practitionerId) {
    throw new HttpError(403, 'Claim.provider does not match your practitioner identity', {
      issueCode: 'forbidden',
    });
  }

  const serviceDates = collectServiceDates(claim);

  // Plan resolution: a plan is a candidate when the member has active
  // coverage over every service date. Overlaps resolve to the latest
  // starting span; gaps and terminations simply leave dates uncovered.
  const plans = await identity.getPlansForPayer(payerOrg.id);
  const candidates = [];
  for (const plan of plans) {
    let covered = true;
    for (const date of serviceDates) {
      if (!(await identity.resolvePaySpan(member.id, plan.id, date))) {
        covered = false;
        break;
      }
    }
    if (covered) {
      candidates.push(plan);
    }
  }
  if (candidates.length === 0) {
    throw new HttpError(
      400,
      'No active coverage for the requested service dates',
      { issueCode: 'invariant' },
    );
  }
  // Deterministic tie-break when several plans cover every service date:
  // prefer plans the submitting office actively participates in (the office
  // can actually bill them), then fall back to lexicographic plan id.
  const ranked = [];
  for (const plan of candidates) {
    let participates = true;
    for (const date of serviceDates) {
      if (!(await identity.getActiveParticipation(auth.officeId, plan.id, date))) {
        participates = false;
        break;
      }
    }
    ranked.push({ plan, participates });
  }
  ranked.sort(
    (a, b) =>
      Number(b.participates) - Number(a.participates) || a.plan.id.localeCompare(b.plan.id),
  );
  const plan = ranked[0].plan;

  await validateItemsAgainstPlan(member.id, plan, auth.officeId, claim, plugins);

  return { member, payerOrg, practitioner, plan, serviceDates };
}

// Persist a claim record together with its ClaimResponse store record.
// Both arguments are full store records: {id, resource, state}.
async function persistClaim(record, responseRecord, plugins) {
  const { store } = plugins;
  record.state.responseId = responseRecord.id;
  record.state.updatedAt = nowIso();
  await store.put('claims', record.id, record);
  await store.put('claimResponses', responseRecord.id, responseRecord);
}

// Coverage cross-check for NEW submissions: every Claim.insurance[].coverage
// must resolve to a Coverage resource in the bundle whose beneficiary is the
// claim's Patient and whose payor includes the claim's insurer. Without this
// a bundle could pair one member's claim with another member's coverage and
// lean on whichever side validated. References are compared by the resources
// they resolve to (urn:uuid and Type/id forms name the same resource). Runs
// after resolveClaimContext so the more specific shape/payer diagnostics win
// when the anchor references themselves are malformed. ClaimUpdates skip
// this: their identity is bound to the stored claim instead (see
// handleUpdate's binding).
function crossCheckCoverage(claim, entries) {
  const patientResource = resolveReference(entries, claim.patient.reference);
  const insurerResource = resolveReference(entries, claim.insurer.reference);
  for (const [index, insurance] of claim.insurance.entries()) {
    const expression = `Claim.insurance[${index}].coverage`;
    const coverage = resolveReference(entries, insurance.coverage.reference);
    if (!coverage || coverage.resourceType !== 'Coverage') {
      throw new HttpError(400, `${expression} must reference a Coverage resource`, {
        issueCode: 'invariant',
      });
    }
    if (
      typeof coverage.beneficiary?.reference !== 'string' ||
      resolveReference(entries, coverage.beneficiary.reference) !== patientResource
    ) {
      throw new HttpError(
        400,
        `${expression} beneficiary must be the claim's patient`,
        { issueCode: 'invariant' },
      );
    }
    const payorMatches = (coverage.payor ?? []).some(
      (payor) =>
        typeof payor?.reference === 'string' &&
        resolveReference(entries, payor.reference) === insurerResource,
    );
    if (!payorMatches) {
      throw new HttpError(
        400,
        `${expression} payor must include the claim's insurer`,
        { issueCode: 'invariant' },
      );
    }
  }
}

// Canonicalize request-scoped references before persistence. urn:uuid
// fullUrls exist only for the duration of the request, so everything
// mappable is rewritten to a durable Type/id form:
//   - clinical/supporting entries (the attachments persisted with the claim)
//     are stamped with a server-generated id, shared by every reference to
//     them within this submission;
//   - identity entries resolve to their store records (the store is the
//     truth): Patient via member identifier, Organization via the org
//     registry, Practitioner via id/NPI, Coverage via the store's
//     coverage-{memberId} convention.
// References that cannot be mapped (urns without an entry, PractitionerRole,
// unresolvable identifiers) are left as-is — documented example behavior.
async function buildCanonicalReferences(entries, claim, context, plugins) {
  const { identity } = plugins;
  const canonical = new Map();
  const patientResource = resolveReference(entries, claim.patient?.reference);

  for (const entry of entries) {
    const resource = entry.resource;
    const key = entry.fullUrl.toLowerCase();
    if (ATTACHMENT_RESOURCE_TYPES.has(resource.resourceType)) {
      // Stamp a generated id when the client did not provide one, so
      // references can address the attachment durably. A client-provided id
      // is kept: Type/id references inside the bundle already name it.
      if (resource.id === undefined) {
        resource.id = fhirId();
      }
      canonical.set(key, `${resource.resourceType}/${resource.id}`);
      continue;
    }
    let mapped;
    if (resource.resourceType === 'Patient') {
      const member = await findPatientMember(resource, plugins);
      if (member) {
        mapped = `Patient/${member.id}`;
      }
    } else if (resource.resourceType === 'Organization') {
      if (typeof resource.id === 'string') {
        const org = await identity.getOrganization(resource.id);
        if (org) {
          mapped = `Organization/${org.id}`;
        }
      }
    } else if (resource.resourceType === 'Practitioner') {
      if (typeof resource.id === 'string') {
        const practitioner = await resolvePractitionerResource(resource, plugins);
        if (practitioner) {
          mapped = `Practitioner/${practitioner.id}`;
        }
      }
    } else if (
      resource.resourceType === 'Coverage' &&
      patientResource &&
      resolveReference(entries, resource.beneficiary?.reference) === patientResource
    ) {
      mapped = `Coverage/coverage-${context.member.id}`;
    }
    if (mapped !== undefined) {
      canonical.set(key, mapped);
    }
  }
  return canonical;
}

// §spec-30/33: the response bundle starts with the ClaimResponse
// (pasResponseBundle) and echoes the stored Claim second — under the
// fullUrl its request entry used — followed by every resource the
// ClaimResponse and the Claim reference, each under the fullUrl it had in
// the request. spec-30 only requires the ClaimResponse's own references
// back, but echoing the Claim additionally requires its closure so the
// response stays reference-complete — the same BFS walk the request
// validator runs (§spec-13). Identity resources and attachments appear when
// the request carried them; nothing here is copied to the store.
function buildResponseEcho(entries, claim, claimResponse, canonical = new Map()) {
  // Resolve references to request entries: by Type/id when the entry carries
  // one, else by the canonicalized reference the submit flow assigned it
  // (attachments get stamped ids; identity resources map to store ids).
  const byRef = new Map();
  const register = (ref, entry) => {
    if (ref && !byRef.has(ref)) {
      byRef.set(ref, entry);
    }
  };
  for (const entry of entries) {
    const { resourceType, id } = entry.resource;
    if (typeof id === 'string') {
      register(`${resourceType}/${id}`, entry);
    }
    if (typeof entry.fullUrl === 'string') {
      // urn:uuid references that could not be canonicalized still point at
      // their request entry by fullUrl (§spec-16/33).
      register(entry.fullUrl, entry);
      register(canonical.get(entry.fullUrl.toLowerCase()), entry);
    }
  }
  const echo = [];
  const seen = new Set();
  const queue = [];
  const push = (fullUrl, resource) => {
    // Echo identity: a resource already echoed keeps its slot. Id-less
    // entries (unmappable identity resources) dedupe by fullUrl instead.
    const key =
      typeof resource.id === 'string' ? `${resource.resourceType}/${resource.id}` : fullUrl;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    echo.push({ fullUrl, resource });
    queue.push(resource);
  };
  const resolveAndPush = (reference) => {
    if (reference.startsWith('Claim/')) {
      // The stored Claim is seeded below; ClaimResponse.request is a
      // matching key, not an inclusion (§spec-30).
      return;
    }
    const entry = byRef.get(reference);
    if (entry) {
      push(entry.fullUrl ?? `urn:uuid:${randomUUID()}`, entry.resource);
    }
  };
  // The stored Claim goes second, under the fullUrl its request entry used:
  // Claim.id-form updates carry the stored id on the request Claim, related
  // form updates carry it on the related target entry (§spec-65).
  const storedClaimEntry =
    entries.find(
      (entry) => entry.resource.resourceType === 'Claim' && entry.resource.id === claim.id,
    ) ?? entries.find((entry) => entry.resource.resourceType === 'Claim');
  push(storedClaimEntry?.fullUrl ?? `urn:uuid:${randomUUID()}`, claim);
  // Then the ClaimResponse's own references (§spec-31), then transitively
  // everything the echoed resources reference.
  for (const reference of collectReferences(claimResponse)) {
    resolveAndPush(reference);
  }
  while (queue.length > 0) {
    for (const reference of collectReferences(queue.pop())) {
      resolveAndPush(reference);
    }
  }
  return echo;
}

async function handleSubmit(req, res) {
  const plugins = req.app.locals.plugins;
  const { audit, identity } = plugins;
  const auth = req.auth;
  identity.requireScope(auth, 'pa.submit');
  const { claim, entries, isUpdate, targetId } = validateSubmitBundle(req.body);

  // Updates are validated against the STORED claim, never against the
  // context the bundle asserts (see handleUpdate's binding). The resolved
  // target (Claim.id form or Claim.related form) is bound onto the claim so
  // the update flow below is targeting-form-agnostic.
  if (isUpdate) {
    claim.id = targetId;
    await handleUpdate(req, res, auth, claim, entries);
    return;
  }

  const context = await resolveClaimContext(auth, claim, entries, plugins);
  crossCheckCoverage(claim, entries);

  // §spec-58: capture the interchange sender id (X12 ISA06) the claim
  // carries on its TransmissionIdentifiers extension. It must be the
  // submitting office's own organization identifier — a claim may not
  // masquerade as another sending system, which would route its
  // notifications to that org's subscriptions. Claims without the extension
  // carry no sender id and never match org-identifier subscriptions
  // (documented deviation). The value is frozen on the record: ClaimUpdates
  // cannot change which sending system a claim belongs to.
  const senderId = interchangeSenderID(claim);
  if (senderId !== null) {
    const officeIdentifier = await identity.getOrganizationIdentifier(auth.officeId);
    if (typeof officeIdentifier !== 'string' || officeIdentifier === '') {
      // Server-side misconfiguration, never a client error: fail loudly.
      throw new Error('Submitting office has no organization identifier');
    }
    if (senderId !== officeIdentifier) {
      throw new HttpError(
        400,
        'Claim TransmissionIdentifiers interchangeSenderID must be the submitting office\'s own identifier (§spec-58/59)',
        { issueCode: 'invariant' },
      );
    }
  }

  // Canonicalize request-scoped references before persistence, then collect
  // the clinical/supporting entries as claim attachments. Identity resources
  // are NOT copied — the store stays the truth (see buildCanonicalReferences).
  const canonical = await buildCanonicalReferences(entries, claim, context, plugins);
  const rewrite = (ref) => canonical.get(ref.toLowerCase()) ?? ref;
  mapReferences(claim, rewrite);
  const attachments = entries
    .filter((entry) => ATTACHMENT_RESOURCE_TYPES.has(entry.resource.resourceType))
    .map((entry) => mapReferences(entry.resource, rewrite));

  claim.id = randomUUID();
  // The server owns meta: every stored resource is version-stamped at
  // creation so reads can expose ETags and writes can honor If-Match.
  claim.meta = meta(1);
  const record = {
    id: claim.id,
    resource: claim,
    state: {
      status: 'active',
      submittedBy: auth.account.id,
      practitionerId: auth.practitionerId,
      officeId: auth.officeId,
      // §spec-58: frozen at $submit; null when the claim carried no
      // TransmissionIdentifiers extension (never matches subscriptions).
      interchangeSenderID: senderId,
      memberId: context.member.id,
      payerOrgId: context.payerOrg.id,
      planId: context.plan.id,
      serviceDates: context.serviceDates,
      decisions: Object.fromEntries(claim.item.map((item) => [item.sequence, REVIEW_PENDED])),
      cancelledItems: [],
      attachments,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
  };
  const responseResource = buildPendedClaimResponse(record);
  const responseRecord = {
    id: responseResource.id,
    claimId: record.id,
    resource: responseResource,
    state: {
      memberId: record.state.memberId,
      officeId: record.state.officeId,
      payerOrgId: record.state.payerOrgId,
    },
  };
  await persistClaim(record, responseRecord, plugins);

  await audit.record({
    actor: { sub: auth.account.id, role: auth.role },
    action: 'claim.submitted',
    resourceType: 'Claim',
    resourceId: claim.id,
    outcome: 'success',
  });
  // §spec-61: the notification carries the same full PAS Response Bundle
  // the submitter receives.
  const responseBundle = pasResponseBundle(
    responseResource,
    buildResponseEcho(entries, claim, responseResource, canonical),
  );
  await notifyClaimResponseUpdate(record, responseBundle, plugins);

  res.status(201).json(responseBundle);
}

// Re-verify an update bundle against the store and bind it to the stored
// claim: the bundle's patient must resolve to the stored claim's member and
// its insurer to the stored claim's payer. A bundle that validates for member
// M1 therefore cannot mutate M2's claim, even within the same office. The
// provider stays bound to the AUTHENTICATED submitter, not the original
// provider: office-level authorization (the X12 278 trading-partner model)
// lets a colleague at the owning office act, and the audit trail records the
// actual actor.
async function bindUpdateIdentity(auth, claim, entries, existing, plugins) {
  const { identity } = plugins;
  const patientResource = resolveReference(entries, claim.patient?.reference);
  const insurerResource = resolveReference(entries, claim.insurer?.reference);
  if (!patientResource || patientResource.resourceType !== 'Patient') {
    throw new HttpError(400, 'Claim.patient must reference a Patient resource in the bundle', {
      issueCode: 'invariant',
    });
  }
  if (!insurerResource || insurerResource.resourceType !== 'Organization') {
    throw new HttpError(400, 'Claim.insurer must reference an Organization resource in the bundle', {
      issueCode: 'invariant',
    });
  }

  const member = await findPatientMember(patientResource, plugins);
  if (!member) {
    throw new HttpError(400, 'Patient identifier does not match a known member', {
      issueCode: 'invariant',
    });
  }
  const payerOrg = await identity.getOrganization(insurerResource.id);
  if (!payerOrg || payerOrg.kind !== 'payer') {
    throw new HttpError(400, 'Claim.insurer must reference a payer organization', {
      issueCode: 'invariant',
    });
  }
  if (member.id !== existing.state.memberId || payerOrg.id !== existing.state.payerOrgId) {
    throw new HttpError(
      400,
      'Claim update must reference the same patient and insurer as the stored claim',
      { issueCode: 'invariant' },
    );
  }

  const practitioner = await resolvePractitionerResource(
    resolveReference(entries, claim.provider?.reference),
    plugins,
  );
  if (!practitioner) {
    throw new HttpError(400, 'Claim.provider does not match a known practitioner', {
      issueCode: 'invariant',
    });
  }
  if (practitioner.id !== auth.practitionerId) {
    throw new HttpError(403, 'Claim.provider does not match your practitioner identity', {
      issueCode: 'forbidden',
    });
  }
}

// ClaimUpdate items are re-validated against the STORED claim's member and
// plan (coverage, products, office participation) — current store state, not
// the bundle's asserted context.
async function validateUpdatedItems(auth, claim, existing, plugins) {
  const { identity } = plugins;
  const plan = await identity.getPlan(existing.state.planId);
  if (!plan) {
    // Same fail-loud stance as a missing ClaimResponse: a dangling plan
    // reference is server-side corruption, never a silent pass.
    throw new Error('Plan missing for claim');
  }
  await validateItemsAgainstPlan(existing.state.memberId, plan, auth.officeId, claim, plugins);
}

// ClaimUpdate: cancel the whole request (certificationType=3), cancel items
// (infoCancelled), or modify/add items (infoChanged). Denied or cancelled
// requests can never be updated (PAS Additional Notes: submit a new request).
async function handleUpdate(req, res, auth, claim, entries) {
  const plugins = req.app.locals.plugins;
  const { audit, store } = plugins;
  const existing = await store.get('claims', claim.id);
  if (!existing || existing.state.officeId !== auth.officeId) {
    // Existence-hidden: another office's claim reads as "not found".
    throw new HttpError(404, 'Claim not found');
  }
  const decisions = Object.values(existing.state.decisions ?? {});
  if (existing.state.status === 'cancelled' || decisions.includes(REVIEW_DENIED)) {
    throw new HttpError(
      409,
      'Denied or cancelled requests cannot be updated; submit a new request',
    );
  }
  // Optimistic concurrency: when the client presents an If-Match taken from
  // an earlier read, a version mismatch means the claim changed underneath
  // it (another update or a payer review) — never merge blindly.
  if (!ifMatchMatches(req.get('if-match'), existing.resource)) {
    throw new HttpError(
      412,
      'If-Match does not match the current version of this claim; read it again and retry',
      { issueCode: 'processing' },
    );
  }

  const response = await store.get('claimResponses', existing.state.responseId);
  if (!response) {
    throw new Error('ClaimResponse missing for claim');
  }

  await bindUpdateIdentity(auth, claim, entries, existing, plugins);

  // Whole-request cancel: certificationType code 3 (Cancel) in the claim's
  // own extension (IG update section; the example's cancel shortcut).
  // Cancelling skips coverage/pay-span re-validation on purpose: lapsed
  // coverage is a primary reason to withdraw a request, and neither PAS nor
  // X12 278 conditions cancellation on live coverage. Identity
  // re-verification, office ownership, and the denied/cancelled 409 rules
  // above still apply. §spec-67: the update need not enumerate items —
  // cancelling the request cancels EVERY stored item, whatever the bundle
  // lists (and no per-item certificationType is required here; the claim-
  // level certType 3 is the cancel signal).
  const cancelsRequest = certificationTypeCodes(claim).includes('3');
  if (cancelsRequest) {
    existing.state.status = 'cancelled';
    for (const item of existing.resource.item) {
      if (!existing.state.cancelledItems.includes(item.sequence)) {
        existing.state.cancelledItems.push(item.sequence);
      }
      applyItemDecision(response.resource, item.sequence, REVIEW_CANCELLED);
      existing.state.decisions[item.sequence] = REVIEW_CANCELLED;
    }
    cancelClaimResponse(response.resource);
    bumpVersion(existing.resource);
    bumpVersion(response.resource);
    await persistClaim(existing, response, plugins);
    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'claim.cancelled',
      resourceType: 'Claim',
      resourceId: existing.id,
      outcome: 'success',
    });
    const responseBundle = pasResponseBundle(
      response.resource,
      buildResponseEcho(entries, existing.resource, response.resource),
    );
    await notifyClaimResponseUpdate(existing, responseBundle, plugins);
    res.status(200).json(responseBundle);
    return;
  }

  // §spec-68: an item-level update must account for every CURRENT item —
  // the update's item list is a superset of the stored sequences (additions
  // are allowed; omissions are a 4xx). supportingInfo is deliberately NOT
  // re-enforced: updates never mutate the stored supportingInfo, so clients
  // are not required to re-declare it (documented server-side immutability).
  const updateSequences = new Set((claim.item ?? []).map((item) => item.sequence));
  for (const storedItem of existing.resource.item) {
    if (!updateSequences.has(storedItem.sequence)) {
      throw new HttpError(
        400,
        `Claim update must include every current item; missing item sequence ${storedItem.sequence}`,
        { issueCode: 'required' },
      );
    }
  }

  await validateUpdatedItems(auth, claim, existing, plugins);

  const changedItems = (claim.item ?? []).filter((item) => hasExtension(item, EXTENSION_INFO_CHANGED));
  // §spec-69: the cancel marker is a MODIFIER extension on the item.
  const cancelledItems = (claim.item ?? []).filter((item) =>
    hasModifierExtension(item, EXTENSION_INFO_CANCELLED),
  );

  const existingSequences = new Set(existing.resource.item.map((item) => item.sequence));
  for (const item of changedItems) {
    if (existing.state.cancelledItems.includes(item.sequence)) {
      throw new HttpError(400, 'Cancelled items cannot be modified; add a new item instead');
    }
    const index = existing.resource.item.findIndex((candidate) => candidate.sequence === item.sequence);
    const replacement = { ...item };
    // Strip the update marker from the stored copy but keep the PAS profile
    // extensions (serviceItemRequestType, certificationType, ...), so the
    // stored Claim stays profile-conforming after an update.
    replacement.extension = (replacement.extension ?? []).filter(
      (ext) => ext.url !== EXTENSION_INFO_CHANGED,
    );
    if (replacement.extension.length === 0) {
      delete replacement.extension;
    }
    if (index >= 0) {
      existing.resource.item[index] = replacement;
    } else if (!existingSequences.has(item.sequence)) {
      existing.resource.item.push(replacement);
      existing.resource.item.sort((a, b) => a.sequence - b.sequence);
    }
    // A modified item is pended again.
    existing.state.decisions[item.sequence] = REVIEW_PENDED;
    applyItemDecision(response.resource, item.sequence, REVIEW_PENDED);
  }

  for (const item of cancelledItems) {
    if (!existingSequences.has(item.sequence)) {
      throw new HttpError(400, `Cannot cancel unknown item sequence ${item.sequence}`);
    }
    // §spec-70: the infoCancelled marker alone is not the cancel signal —
    // the item must also carry the X12 certificationType 3 (Cancel), as in
    // the IG's update examples.
    if (!certificationTypeCodes(item).includes('3')) {
      throw new HttpError(
        400,
        `Cancelled item ${item.sequence} must carry certificationType 3`,
        { issueCode: 'required' },
      );
    }
    if (!existing.state.cancelledItems.includes(item.sequence)) {
      existing.state.cancelledItems.push(item.sequence);
    }
    existing.state.decisions[item.sequence] = REVIEW_CANCELLED;
    applyItemDecision(response.resource, item.sequence, REVIEW_CANCELLED);
  }

  bumpVersion(existing.resource);
  bumpVersion(response.resource);
  await persistClaim(existing, response, plugins);
  await audit.record({
    actor: { sub: auth.account.id, role: auth.role },
    action: 'claim.updated',
    resourceType: 'Claim',
    resourceId: existing.id,
    outcome: 'success',
  });
  const responseBundle = pasResponseBundle(
    response.resource,
    buildResponseEcho(entries, existing.resource, response.resource),
  );
  await notifyClaimResponseUpdate(existing, responseBundle, plugins);
  res.status(200).json(responseBundle);
}

// §spec-47/48: TRN-form inquiry lookup. The example never rotates TRNs —
// updates mutate the stored claim and ClaimResponse in place — so a TRN
// search always resolves to the CURRENT authorization response, which is
// exactly what §spec-47/48 require (the IG's REF-NT/REF-BB replacement
// extensions do not exist in the R4 package; documented in README). The
// scan is example-scale: a production server would index TRNs.
async function findClaimByTrn(identifiers, plugins) {
  const { store } = plugins;
  const wanted = (identifiers ?? []).filter(
    (identifier) =>
      typeof identifier?.system === 'string' && typeof identifier?.value === 'string',
  );
  for (const record of await store.list('claims')) {
    for (const identifier of record.resource.identifier ?? []) {
      if (wanted.some((w) => w.system === identifier.system && w.value === identifier.value)) {
        return record;
      }
    }
  }
  return undefined;
}

// §spec-53: the patient stated in a TRN-form inquiry must match the stored
// claim's patient — the member id is the access-control anchor. Both sides
// normalize (a Patient/<id> reference and a bare id compare equal); the
// validator guarantees the references are strings here.
function statedPatientMatches(claim, record) {
  const statedId = claim.patient.reference.replace(/^Patient\//, '');
  const storedId = record.resource.patient.reference.replace(/^Patient\//, '');
  return statedId === storedId;
}

// §spec-43: inquiry items may carry productOrService codings as a service
// filter. The data-absent-reason 'not-applicable' code — or no codings at
// all — means "no specific service", never a filter (an empty result here).
// Otherwise the claim matches only when one of its items' productOrService
// codings intersects the requested set on system+code.
function collectServiceFilter(claim) {
  const codings = [];
  for (const item of claim.item ?? []) {
    for (const coding of item.productOrService?.coding ?? []) {
      if (
        coding.system === DATA_ABSENT_REASON_SYSTEM &&
        coding.code === DATA_ABSENT_NOT_APPLICABLE
      ) {
        return [];
      }
      codings.push(coding);
    }
  }
  return codings;
}

function claimMatchesServiceFilter(record, codings) {
  for (const item of record.resource.item ?? []) {
    for (const coding of item.productOrService?.coding ?? []) {
      if (codings.some((f) => f.system === coding.system && f.code === coding.code)) {
        return true;
      }
    }
  }
  return false;
}

// $inquiry: right-to-know. Each referenced Claim is returned only when the
// caller is entitled (member: own patient; provider: own office; payer
// reviewer: own payer org). Everything else is suppressed — the response
// carries an OperationOutcome warning with the §spec-50 alternative-mechanism
// contact line instead. Entitled claims come back per the inquiry response
// bundle profile: ClaimResponse first, then each entitled Claim echoed under
// the fullUrl its request entry used (§spec-33), then the claim's persisted
// attachments. Entries are addressed by id or by TRN (§spec-47/48); a TRN-
// form entry must also state the matching patient (§spec-53). The §spec-43
// productOrService filter silently excludes non-matching claims — client
// intent, not access control, so exclusions are never counted as suppressed
// (counting them would leak which claims exist).
async function handleInquiry(req, res) {
  const plugins = req.app.locals.plugins;
  const { audit, identity, store } = plugins;
  const auth = req.auth;
  identity.requireScope(auth, 'pa.inquire');
  const requests = validateInquiryBundle(req.body);

  const responseEntries = [];
  const echoEntries = [];
  const attachmentEntries = [];
  let suppressed = 0;
  for (const requestEntry of requests) {
    const claim = requestEntry.resource;
    const byId = typeof claim.id === 'string';
    const record = byId
      ? await store.get('claims', claim.id)
      : await findClaimByTrn(claim.identifier, plugins);
    let entitled = Boolean(record);
    if (entitled) {
      entitled =
        (auth.role === 'member' && record.state.memberId === auth.memberId) ||
        (auth.role === 'provider' && record.state.officeId === auth.officeId) ||
        (auth.role === 'payerReviewer' && record.state.payerOrgId === auth.payerOrgId);
      // §spec-53: the TRN form's stated patient must match the claim.
      if (entitled && !byId && !statedPatientMatches(claim, record)) {
        entitled = false;
      }
    }
    if (!entitled) {
      suppressed += 1;
      continue;
    }
    const filterCodings = collectServiceFilter(claim);
    if (filterCodings.length > 0 && !claimMatchesServiceFilter(record, filterCodings)) {
      continue;
    }
    // Echo the stored Claim under the fullUrl the request entry used; a
    // request entry without one gets a fresh urn:uuid.
    echoEntries.push({
      fullUrl: requestEntry.fullUrl ?? `urn:uuid:${randomUUID()}`,
      resource: record.resource,
    });
    const response = await store.get('claimResponses', record.state.responseId);
    if (response) {
      responseEntries.push({
        fullUrl: `urn:uuid:${response.resource.id}`,
        resource: response.resource,
      });
    }
    for (const attachment of record.state.attachments ?? []) {
      if (attachment) {
        attachmentEntries.push({
          fullUrl: `urn:uuid:${attachment.id}`,
          resource: attachment,
        });
      }
    }
  }
  if (suppressed > 0) {
    responseEntries.push({
      fullUrl: `urn:uuid:${randomUUID()}`,
      resource: suppressedOutcome(suppressed, suppressionContact()),
    });
  }

  await audit.record({
    actor: { sub: auth.account.id, role: auth.role },
    action: 'claim.inquired',
    resourceType: 'Claim',
    resourceId: requests.length === 1 ? (requests[0].resource.id ?? null) : null,
    outcome: suppressed > 0 ? `partial:${suppressed}-suppressed` : 'success',
  });

  res.json(inquiryResponseBundle([...responseEntries, ...echoEntries, ...attachmentEntries]));
}

// GET /Claim?patient=... — member: own resources only (404 otherwise,
// existence-hidden); provider: own office; payer reviewer: own payer.
async function handleSearch(req, res) {
  const { identity, store } = req.app.locals.plugins;
  const auth = req.auth;
  const isMember = identity.hasScope(auth, 'member.read');
  const isProviderSide = identity.hasScope(auth, 'pa.inquire');
  if (!isMember && !isProviderSide) {
    throw new HttpError(403, 'Claim search requires the member.read or pa.inquire scope', {
      issueCode: 'forbidden',
    });
  }

  const patientId = parsePatientParam(req.query.patient);
  const all = await store.list('claims');
  let visible;
  if (auth.role === 'member') {
    if (patientId === undefined) {
      throw new HttpError(400, 'Members must search with ?patient=Patient/{id}', {
        issueCode: 'required',
      });
    }
    if (patientId !== auth.memberId) {
      throw new HttpError(404, 'Patient not found');
    }
    visible = all.filter((record) => record.state.memberId === auth.memberId);
  } else if (auth.role === 'provider') {
    visible = all.filter((record) => record.state.officeId === auth.officeId);
    if (patientId) {
      visible = visible.filter(
        (record) => record.resource.patient?.reference?.split('/')[1] === patientId,
      );
    }
  } else if (auth.role === 'payerReviewer') {
    visible = all.filter((record) => record.state.payerOrgId === auth.payerOrgId);
    if (patientId) {
      visible = visible.filter(
        (record) => record.resource.patient?.reference?.split('/')[1] === patientId,
      );
    }
  } else {
    visible = [];
  }
  visible.sort((a, b) => a.state.createdAt.localeCompare(b.state.createdAt));

  // Optional filters compose with the caller's scope: `created` (date part
  // of the claim's created dateTime) and `insurer` (resolved payer org).
  const created = parseCreatedParam(req.query.created);
  if (created) {
    visible = visible.filter((record) => matchesCreatedFilter(record.resource.created, created));
  }
  const insurer = parseInsurerParam(req.query.insurer);
  if (insurer) {
    visible = visible.filter((record) => record.state.payerOrgId === insurer);
  }

  // Pagination: _count (default 20, cap 100) + opaque page cursor. The next
  // link is built from the configured public origin, never the Host header.
  const { count, offset } = parsePagination(req.query);
  const nextUrl =
    offset + count < visible.length
      ? buildNextLink({
          origin: publicBaseUrl(),
          path: '/fhir/R4/Claim',
          query: req.query,
          offset,
          count,
        })
      : undefined;
  res.json(
    searchBundle(
      visible.map((record) => record.resource),
      publicBaseUrl(),
      { count, offset, nextUrl },
    ),
  );
}

async function handleRead(req, res) {
  const { store } = req.app.locals.plugins;
  const auth = req.auth;
  const id = req.params.id;
  if (!isSafeId(id)) {
    throw new HttpError(404, 'Claim not found');
  }
  const record = await store.get('claims', id);
  const entitled =
    record &&
    ((auth.role === 'member' && record.state.memberId === auth.memberId) ||
      (auth.role === 'provider' && record.state.officeId === auth.officeId) ||
      (auth.role === 'payerReviewer' && record.state.payerOrgId === auth.payerOrgId));
  if (!entitled) {
    throw new HttpError(404, 'Claim not found');
  }
  // Conditional-read metadata: ETag from meta.versionId, Last-Modified from
  // meta.lastUpdated (both feed If-Match on subsequent writes).
  res.set('ETag', etagFor(record.resource));
  const lastUpdated = Date.parse(record.resource.meta?.lastUpdated ?? '');
  if (!Number.isNaN(lastUpdated)) {
    res.set('Last-Modified', new Date(lastUpdated).toUTCString());
  }
  res.json(record.resource);
}

router.post('/$submit', handleSubmit);
router.post('/$inquiry', handleInquiry);
router.get('/', handleSearch);
router.get('/:id', handleRead);

export default { path: '/Claim', router };