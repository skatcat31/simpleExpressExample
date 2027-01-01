// Read-only reference resources: Patient, Coverage, PractitionerRole,
// Organization, Practitioner. These give clients the FHIR-shaped views they
// need to interpret Claims (who is the member, what coverage exists, who
// works where). Access rules:
//
//   - Patient / Coverage: member.read scope; the caller's own record only
//     (HIPAA §164.524 right of access; everything else is 404).
//   - PractitionerRole / Organization / Practitioner: pa.inquire scope
//     (members get 403); providers see their own office/practitioner, payer
//     reviewers see requestors connected to their own plan family.
//
// Coverage is a demo projection: id "coverage-{memberId}" renders the
// member's latest active pay span as a Coverage resource. PractitionerRole
// ids are "role-{linkId}".

import { Router } from 'express';
import { HttpError } from '../../../lib/errors.js';
import { isSafeId, meta } from '../fhir.service.js';

const router = Router();

const NPI_SYSTEM = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-npi';

function requireId(param) {
  if (!isSafeId(param)) {
    throw new HttpError(404, 'Resource not found');
  }
  return param;
}

// --- Patient (own record only) -------------------------------------------

router.get('/Patient/:id', async (req, res, next) => {
  try {
    const { identity } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'member.read');
    const id = requireId(req.params.id);
    if (id !== auth.memberId) {
      throw new HttpError(404, 'Patient not found');
    }
    const member = await identity.getMember(id);
    if (!member) {
      throw new HttpError(404, 'Patient not found');
    }
    res.json({
      resourceType: 'Patient',
      id: member.id,
      meta: meta(1),
      name: member.name,
      identifier: (member.memberIds ?? []).map((slice) => ({
        system: slice.system,
        value: slice.value,
      })),
    });
  } catch (error) {
    next(error);
  }
});

// --- Coverage (demo projection of the latest active pay span) -------------

router.get('/Coverage/:id', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'member.read');
    const id = requireId(req.params.id);
    const prefix = 'coverage-';
    if (!id.startsWith(prefix)) {
      throw new HttpError(404, 'Coverage not found');
    }
    const memberId = id.slice(prefix.length);
    if (memberId !== auth.memberId) {
      throw new HttpError(404, 'Coverage not found');
    }
    const member = await identity.getMember(memberId);
    if (!member) {
      throw new HttpError(404, 'Coverage not found');
    }
    const spans = (await store.list('paySpans')).filter(
      (span) => span.memberId === memberId && identity.isActiveOn(span, identity.todayISO()),
    );
    if (spans.length === 0) {
      throw new HttpError(404, 'No active coverage for this member');
    }
    const latest = [...spans].sort((a, b) => (a.activeFrom < b.activeFrom ? 1 : -1))[0];
    const plan = await identity.getPlan(latest.planId);
    if (!plan) {
      throw new HttpError(404, 'No active coverage for this member');
    }
    const memberSlice = (member.memberIds ?? []).find(
      (slice) => slice.payerOrgId === plan.payerOrgId,
    );
    res.json({
      resourceType: 'Coverage',
      id,
      meta: meta(1),
      status: 'active',
      beneficiary: { reference: `Patient/${member.id}` },
      payor: [{ reference: `Organization/${plan.payerOrgId}` }],
      identifier: memberSlice
        ? [{ system: memberSlice.system, value: memberSlice.value }]
        : [],
      period: {
        start: latest.activeFrom,
        ...(latest.activeTo ? { end: latest.activeTo } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
});

// --- PractitionerRole (own link for providers; plan-connected for payers) --

router.get('/PractitionerRole/:id', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.inquire');
    const id = requireId(req.params.id);
    const prefix = 'role-';
    if (!id.startsWith(prefix)) {
      throw new HttpError(404, 'PractitionerRole not found');
    }
    const linkId = id.slice(prefix.length);
    const links = await store.list('providerOfficeLinks');
    const link = links.find((candidate) => candidate.id === linkId);
    if (!link) {
      throw new HttpError(404, 'PractitionerRole not found');
    }
    let entitled = false;
    if (auth.role === 'provider') {
      entitled = link.practitionerId === auth.practitionerId;
    } else if (auth.role === 'payerReviewer') {
      entitled = await identity.officeParticipatesWithPayer(link.officeId, auth.payerOrgId);
    }
    if (!entitled) {
      throw new HttpError(404, 'PractitionerRole not found');
    }
    res.json({
      resourceType: 'PractitionerRole',
      id,
      meta: meta(1),
      active: link.status === 'active',
      period: {
        start: link.activeFrom,
        ...(link.activeTo ? { end: link.activeTo } : {}),
      },
      practitioner: { reference: `Practitioner/${link.practitionerId}` },
      organization: { reference: `Organization/${link.officeId}` },
    });
  } catch (error) {
    next(error);
  }
});

// --- Organization (own office for providers; own payer for reviewers) -----

router.get('/Organization/:id', async (req, res, next) => {
  try {
    const { identity } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.inquire');
    const id = requireId(req.params.id);
    const entitled =
      (auth.role === 'provider' && id === auth.officeId) ||
      (auth.role === 'payerReviewer' && id === auth.payerOrgId);
    if (!entitled) {
      throw new HttpError(404, 'Organization not found');
    }
    const org = await identity.getOrganization(id);
    if (!org) {
      throw new HttpError(404, 'Organization not found');
    }
    res.json({
      resourceType: 'Organization',
      id: org.id,
      meta: meta(1),
      name: org.name,
      ...(org.identifier ? { identifier: [org.identifier] } : {}),
      ...(org.address ? { address: org.address } : {}),
    });
  } catch (error) {
    next(error);
  }
});

// --- Practitioner (own for providers; plan-connected for payers) ----------

router.get('/Practitioner/:id', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.inquire');
    const id = requireId(req.params.id);
    let entitled = false;
    if (auth.role === 'provider') {
      entitled = id === auth.practitionerId;
    } else if (auth.role === 'payerReviewer') {
      const links = await store.list('providerOfficeLinks');
      for (const link of links) {
        if (
          link.practitionerId === id &&
          identity.isActiveOn(link, identity.todayISO()) &&
          (await identity.officeParticipatesWithPayer(link.officeId, auth.payerOrgId))
        ) {
          entitled = true;
          break;
        }
      }
    }
    if (!entitled) {
      throw new HttpError(404, 'Practitioner not found');
    }
    const practitioner = await identity.getPractitioner(id);
    if (!practitioner) {
      throw new HttpError(404, 'Practitioner not found');
    }
    res.json({
      resourceType: 'Practitioner',
      id: practitioner.id,
      meta: meta(1),
      name: practitioner.name,
      identifier: [{ system: NPI_SYSTEM, value: practitioner.npi }],
      active: true,
    });
  } catch (error) {
    next(error);
  }
});

export default { path: '/', router };