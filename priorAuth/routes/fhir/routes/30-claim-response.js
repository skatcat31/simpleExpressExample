// ClaimResponse resource: patient search + read. Members see only their own
// adjudications (HIPAA §164.524 right of access); providers see their
// office's; payer reviewers see their payer's. Everything else is 404
// (existence-hidden).

import { Router } from 'express';
import { publicBaseUrl } from '../../../lib/config.js';
import { HttpError } from '../../../lib/errors.js';
import { etagFor, isSafeId } from '../../../lib/fhir.js';
import { searchBundle } from '../../../lib/pas.js';
import {
  buildNextLink,
  matchesCreatedFilter,
  parseCreatedParam,
  parseInsurerParam,
  parsePagination,
} from '../../../lib/search-params.js';
import identity from '../../../plugins/identity.js';
import store from '../../../plugins/store.js';

const router = Router();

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

async function handleSearch(req, res) {
  const auth = req.auth;
  const isMember = identity.hasScope(auth, 'member.read');
  const isProviderSide = identity.hasScope(auth, 'pa.inquire');
  if (!isMember && !isProviderSide) {
    throw new HttpError(403, 'ClaimResponse search requires the member.read or pa.inquire scope', {
      issueCode: 'forbidden',
    });
  }

  const patientId = parsePatientParam(req.query.patient);
  const all = await store.list('claimResponses');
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

  // Optional filters compose with the caller's scope (see 20-claim.js).
  const created = parseCreatedParam(req.query.created);
  if (created) {
    visible = visible.filter((record) => matchesCreatedFilter(record.resource.created, created));
  }
  const insurer = parseInsurerParam(req.query.insurer);
  if (insurer) {
    visible = visible.filter((record) => record.state.payerOrgId === insurer);
  }

  const { count, offset } = parsePagination(req.query);
  const nextUrl =
    offset + count < visible.length
      ? buildNextLink({
          origin: publicBaseUrl(),
          path: '/fhir/R4/ClaimResponse',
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
  const auth = req.auth;
  const id = req.params.id;
  if (!isSafeId(id)) {
    throw new HttpError(404, 'ClaimResponse not found');
  }
  const record = await store.get('claimResponses', id);
  const entitled =
    record &&
    ((auth.role === 'member' && record.state.memberId === auth.memberId) ||
      (auth.role === 'provider' && record.state.officeId === auth.officeId) ||
      (auth.role === 'payerReviewer' && record.state.payerOrgId === auth.payerOrgId));
  if (!entitled) {
    throw new HttpError(404, 'ClaimResponse not found');
  }
  // Conditional-read metadata (see 20-claim.js): ETag + Last-Modified.
  res.set('ETag', etagFor(record.resource));
  const lastUpdated = Date.parse(record.resource.meta?.lastUpdated ?? '');
  if (!Number.isNaN(lastUpdated)) {
    res.set('Last-Modified', new Date(lastUpdated).toUTCString());
  }
  res.json(record.resource);
}

router.get('/', handleSearch);
router.get('/:id', handleRead);

export default { path: '/ClaimResponse', router };