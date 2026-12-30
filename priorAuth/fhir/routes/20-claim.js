// Claim resource: $submit (new request + ClaimUpdate cancel/modify),
// $inquiry (right-to-know), patient search, and read.
//
// Every mutation re-verifies the full identity chain against the store:
//   token practitioner == claim provider; member identifier -> member;
//   insurer -> payer organization; member pay span active over every
//   service date; service code is a product of the resolved plan; office
//   participates in the resolved plan. Claims are hints; the store is truth.

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import {
  EXTENSION_CERTIFICATION_TYPE,
  EXTENSION_INFO_CANCELLED,
  EXTENSION_INFO_CHANGED,
  getExtension,
  hasExtension,
  nowIso,
  resolveReference,
} from '../../lib/fhir.js';
import { HttpError } from '../../lib/errors.js';
import {
  REVIEW_CANCELLED,
  REVIEW_DENIED,
  REVIEW_PENDED,
  applyItemDecision,
  bumpVersion,
  buildPendedClaimResponse,
  cancelClaimResponse,
  collectionBundle,
  searchBundle,
  suppressedOutcome,
} from '../../lib/pas.js';
import { validateInquiryBundle, validateSubmitBundle } from '../../lib/validate-bundle.js';
import { notifyClaimResponseUpdate } from '../../lib/notify.js';
import audit from '../../plugins/audit.js';
import identity from '../../plugins/identity.js';
import store from '../../plugins/store.js';

const ID_RE = /^[A-Za-z0-9-.]{1,64}$/;
const MEMBER_ID_SYSTEM = 'http://example.org/fhir/member-id';
const NPI_SYSTEM = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-npi';

const router = Router();

function baseUrl(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function patientIdentifierValue(patientResource) {
  const identifiers = patientResource?.identifier ?? [];
  const preferred = identifiers.find((identifier) => identifier?.system === MEMBER_ID_SYSTEM);
  return (preferred ?? identifiers[0])?.value;
}

async function resolvePractitionerResource(resource) {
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
// billablePeriod fallback (documented simplification).
function collectServiceDates(claim) {
  const dates = new Set();
  for (const item of claim.item) {
    const itemDates = itemServiceDates(item);
    if (itemDates.length > 0) {
      for (const date of itemDates) {
        dates.add(date);
      }
    } else {
      dates.add(claim.billablePeriod.start);
      if (claim.billablePeriod.end) {
        dates.add(claim.billablePeriod.end);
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
  return id;
}

// Resolve member, payer org, practitioner, plan, and per-date coverage.
// Throws HttpError(400/403) with client-safe diagnostics on any failure.
async function resolveClaimContext(auth, claim, entries) {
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

  const member = await identity.findMemberByMemberIdValue(patientIdentifierValue(patientResource));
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

  const practitioner = await resolvePractitionerResource(providerResource);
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

  // Per-item product + coverage check.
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
    for (const date of itemServiceDates(item).length > 0
      ? itemServiceDates(item)
      : [claim.billablePeriod.start]) {
      const span = await identity.resolvePaySpanForProduct(member.id, plan.id, date, product.id);
      if (!span) {
        throw new HttpError(
          400,
          `No active coverage for service code ${coding?.code} on ${date}`,
          { issueCode: 'invariant' },
        );
      }
    }
  }

  // Office participation in the resolved plan over the service dates.
  for (const date of serviceDates) {
    if (!(await identity.getActiveParticipation(auth.officeId, plan.id, date))) {
      throw new HttpError(
        400,
        'Your office does not have an active participation with the resolved plan for the service dates',
        { issueCode: 'invariant' },
      );
    }
  }

  return { member, payerOrg, practitioner, plan, serviceDates };
}

// Persist a claim record together with its ClaimResponse store record.
// Both arguments are full store records: {id, resource, state}.
async function persistClaim(record, responseRecord) {
  record.state.responseId = responseRecord.id;
  record.state.updatedAt = nowIso();
  await store.put('claims', record.id, record);
  await store.put('claimResponses', responseRecord.id, responseRecord);
}

async function handleSubmit(req, res) {
  const auth = req.auth;
  identity.requireScope(auth, 'pa.submit');
  const { claim, entries, isUpdate } = validateSubmitBundle(req.body);
  const context = await resolveClaimContext(auth, claim, entries);

  if (isUpdate) {
    await handleUpdate(req, res, auth, claim, context);
    return;
  }

  claim.id = randomUUID();
  const record = {
    id: claim.id,
    resource: claim,
    state: {
      status: 'active',
      submittedBy: auth.account.id,
      practitionerId: auth.practitionerId,
      officeId: auth.officeId,
      memberId: context.member.id,
      payerOrgId: context.payerOrg.id,
      planId: context.plan.id,
      serviceDates: context.serviceDates,
      decisions: Object.fromEntries(claim.item.map((item) => [item.sequence, REVIEW_PENDED])),
      cancelledItems: [],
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
  await persistClaim(record, responseRecord);

  await audit.record({
    actor: { sub: auth.account.id, role: auth.role },
    action: 'claim.submitted',
    resourceType: 'Claim',
    resourceId: claim.id,
    outcome: 'success',
  });
  await notifyClaimResponseUpdate(responseResource, record);

  res.status(201).json(collectionBundle(claim, responseResource));
}

// ClaimUpdate: cancel the whole request (certificationType=3), cancel items
// (infoCancelled), or modify/add items (infoChanged). Denied or cancelled
// requests can never be updated (PAS Additional Notes: submit a new request).
async function handleUpdate(req, res, auth, claim, context) {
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

  const response = await store.get('claimResponses', existing.state.responseId);
  if (!response) {
    throw new Error('ClaimResponse missing for claim');
  }

  const cancelsRequest = getExtension(claim, EXTENSION_CERTIFICATION_TYPE)?.valueInteger === 3;
  if (cancelsRequest) {
    existing.state.status = 'cancelled';
    for (const item of claim.item ?? []) {
      if (!existing.state.cancelledItems.includes(item.sequence)) {
        existing.state.cancelledItems.push(item.sequence);
      }
      applyItemDecision(response.resource, item.sequence, REVIEW_CANCELLED);
      existing.state.decisions[item.sequence] = REVIEW_CANCELLED;
    }
    cancelClaimResponse(response.resource);
    bumpVersion(existing.resource);
    bumpVersion(response.resource);
    await persistClaim(existing, response);
    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'claim.cancelled',
      resourceType: 'Claim',
      resourceId: existing.id,
      outcome: 'success',
    });
    await notifyClaimResponseUpdate(response.resource, existing);
    res.status(200).json(collectionBundle(existing.resource, response.resource));
    return;
  }

  const changedItems = (claim.item ?? []).filter((item) => hasExtension(item, EXTENSION_INFO_CHANGED));
  const cancelledItems = (claim.item ?? []).filter((item) => hasExtension(item, EXTENSION_INFO_CANCELLED));

  const existingSequences = new Set(existing.resource.item.map((item) => item.sequence));
  for (const item of changedItems) {
    if (existing.state.cancelledItems.includes(item.sequence)) {
      throw new HttpError(400, 'Cancelled items cannot be modified; add a new item instead');
    }
    const index = existing.resource.item.findIndex((candidate) => candidate.sequence === item.sequence);
    const replacement = { ...item };
    delete replacement.extension;
    if (index >= 0) {
      existing.resource.item[index] = replacement;
    } else if (!existingSequences.has(item.sequence)) {
      existing.resource.item.push(replacement);
      existing.resource.item.sort((a, b) => a.sequence - b.sequence);
    }
    // A modified item is pended again.
    existing.state.decisions[item.sequence] = REVIEW_PENDED;
    applyItemDecision(response.resource, item.sequence, REVIEW_PENDED);
    const responseItem = response.resource.item.find((candidate) => candidate.sequence === item.sequence);
    if (responseItem && replacement.productOrService) {
      responseItem.detail = {
        sequence: replacement.sequence,
        productOrService: replacement.productOrService,
      };
    }
  }

  for (const item of cancelledItems) {
    if (!existingSequences.has(item.sequence)) {
      throw new HttpError(400, `Cannot cancel unknown item sequence ${item.sequence}`);
    }
    if (!existing.state.cancelledItems.includes(item.sequence)) {
      existing.state.cancelledItems.push(item.sequence);
    }
    existing.state.decisions[item.sequence] = REVIEW_CANCELLED;
    applyItemDecision(response.resource, item.sequence, REVIEW_CANCELLED);
  }

  bumpVersion(existing.resource);
  bumpVersion(response.resource);
  await persistClaim(existing, response);
  await audit.record({
    actor: { sub: auth.account.id, role: auth.role },
    action: 'claim.updated',
    resourceType: 'Claim',
    resourceId: existing.id,
    outcome: 'success',
  });
  await notifyClaimResponseUpdate(response.resource, existing);
  res.status(200).json(collectionBundle(existing.resource, response.resource));
}

// $inquiry: right-to-know. Each referenced Claim is returned only when the
// caller is entitled (member: own patient; provider: own office; payer
// reviewer: own payer org). Everything else is suppressed — the response
// carries an OperationOutcome warning instead (PAS §spec-49/50 spirit).
async function handleInquiry(req, res) {
  const auth = req.auth;
  identity.requireScope(auth, 'pa.inquire');
  const claims = validateInquiryBundle(req.body);

  const resources = [];
  let suppressed = 0;
  for (const claim of claims) {
    const record = await store.get('claims', claim.id);
    const entitled =
      record &&
      ((auth.role === 'member' && record.state.memberId === auth.memberId) ||
        (auth.role === 'provider' && record.state.officeId === auth.officeId) ||
        (auth.role === 'payerReviewer' && record.state.payerOrgId === auth.payerOrgId));
    if (!entitled) {
      suppressed += 1;
      continue;
    }
    resources.push(record.resource);
    const response = await store.get('claimResponses', record.state.responseId);
    if (response) {
      resources.push(response.resource);
    }
  }
  if (suppressed > 0) {
    resources.push(suppressedOutcome(suppressed));
  }

  await audit.record({
    actor: { sub: auth.account.id, role: auth.role },
    action: 'claim.inquired',
    resourceType: 'Claim',
    resourceId: claims.length === 1 ? claims[0].id : null,
    outcome: suppressed > 0 ? `partial:${suppressed}-suppressed` : 'success',
  });

  res.json(collectionBundle(...resources));
}

// GET /Claim?patient=... — member: own resources only (404 otherwise,
// existence-hidden); provider: own office; payer reviewer: own payer.
async function handleSearch(req, res) {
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
  res.json(searchBundle(visible.map((record) => record.resource), baseUrl(req)));
}

async function handleRead(req, res) {
  const auth = req.auth;
  const id = req.params.id;
  if (!ID_RE.test(id)) {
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
  res.json(record.resource);
}

router.post('/$submit', handleSubmit);
router.post('/$inquiry', handleInquiry);
router.get('/', handleSearch);
router.get('/:id', handleRead);

export default { path: '/Claim', router };