// Task resource — the FAM (§ainfo-4..7) surface. When a payer reviewer
// pends a claim with attachment requests ($review), each request type
// lands here as a PAS Task profile resource; the provider completes the
// task through $submit-attachment, which appends the resource to the
// claim's attachments (surfaced by $inquiry) and flips the task to
// completed. The claim stays pended, so the payer reviewer can decide it
// again whenever they choose.
//
// Visibility (existence-hidden 404): providers see the tasks of their own
// office; payer reviewers see the tasks they created. Members get 403 —
// FAM is a provider<->payer channel. $submit-attachment is provider-side
// (pa.submit) and office-bound like every other claim write.

import { Router } from 'express';
import { publicBaseUrl } from '../../../lib/config.js';
import { HttpError } from '../../../lib/errors.js';
import { etagFor, fhirId, isSafeId, nowIso } from '../fhir.service.js';
import { LOINC_SYSTEM } from '../fam.service.js';
import { bumpVersion, searchBundle } from '../pas.service.js';
import { buildNextLink, parsePagination } from '../search-params.service.js';

const router = Router();

function taskVisibleTo(record, auth) {
  // Providers see their office's tasks; payer reviewers see the tasks they
  // created. Both surfaces scope-gate upstream (pa.inquire), so the
  // fallback comparison simply hides anything that is not the caller's.
  if (auth.role === 'payerReviewer') {
    return record.state.payerOrgId === auth.payerOrgId;
  }
  return record.state.officeId === auth.officeId;
}

function parseReferenceIdParam(value, typeName) {
  if (typeof value !== 'string') {
    throw new HttpError(400, `${typeName} search parameter must be a string`);
  }
  const id = value.startsWith(`${typeName}/`) ? value.slice(`${typeName}/`.length) : value;
  if (id.includes('/') || !isSafeId(id)) {
    throw new HttpError(400, `${typeName} search parameter must be a valid FHIR id`);
  }
  return id;
}

router.get('/', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.inquire');
    const all = await store.list('tasks');
    let visible = all.filter((record) => taskVisibleTo(record, auth));
    // The store is keyed by id; sort by creation for deterministic output.
    visible.sort(
      (a, b) =>
        a.state.createdAt.localeCompare(b.state.createdAt) || a.id.localeCompare(b.id),
    );
    const status = req.query.status;
    if (status !== undefined) {
      if (typeof status !== 'string') {
        throw new HttpError(400, 'status search parameter must be a string');
      }
      visible = visible.filter((record) => record.resource.status === status);
    }
    const forParam = req.query.for;
    if (forParam !== undefined) {
      const patientId = parseReferenceIdParam(forParam, 'Patient');
      visible = visible.filter(
        (record) => record.resource.for.reference.split('/')[1] === patientId,
      );
    }
    const { count, offset } = parsePagination(req.query);
    const nextUrl =
      offset + count < visible.length
        ? buildNextLink({
            origin: publicBaseUrl(),
            path: '/fhir/R4/Task',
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
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.inquire');
    const id = req.params.id;
    if (!isSafeId(id)) {
      throw new HttpError(404, 'Task not found');
    }
    const record = await store.get('tasks', id);
    if (!record || !taskVisibleTo(record, auth)) {
      // Existence-hidden: another tenant's task reads as "not found".
      throw new HttpError(404, 'Task not found');
    }
    // Conditional-read metadata (see 30-claim-response.js). The task's meta
    // is always stamped at creation, so parse unconditionally.
    res.set('ETag', etagFor(record.resource));
    res.set('Last-Modified', new Date(Date.parse(record.resource.meta.lastUpdated)).toUTCString());
    res.json(record.resource);
  } catch (error) {
    next(error);
  }
});

// POST /fhir/R4/Task/{id}/$submit-attachment — EXAMPLE-SPECIFIC operation
// standing in for the CDex $submit-attachment call (the PAS package ships
// no OperationDefinition for it; PASTempCodes carries a `CDEX` code that
// only names the flow). The provider posts ONE attachment resource:
//
//   - a `code` task (LOINC or PWK01 request) takes a DocumentReference.
//     Solicited documents must carry one of the requested LOINC codes in
//     type.coding; PWK01 requests accept any DocumentReference (X12 755
//     has no local expansion and no defined mapping to DocumentReference
//     — documented deviation).
//   - a `questionnaire` task (102089-0 request) takes a
//     QuestionnaireResponse whose questionnaire reference resolves to the
//     task's TRN-keyed Questionnaire (§ainfo-3: the TRN is the DTR context
//     id; the seeded Questionnaire is the example's DTR library stand-in).
//
// The resource is appended to the claim's attachments and the task flips
// to completed. No subscription notification fires: the ClaimResponse is
// untouched — the payer learns of the submission by reading the claim
// ($inquiry) or the task.
router.post('/:id/$submit-attachment', async (req, res, next) => {
  try {
    const { audit, identity, store } = req.app.locals.plugins;
    const auth = req.auth;
    identity.requireScope(auth, 'pa.submit');

    const id = req.params.id;
    if (!isSafeId(id)) {
      throw new HttpError(404, 'Task not found');
    }
    const record = await store.get('tasks', id);
    if (!record || record.state.officeId !== auth.officeId) {
      // Existence-hidden: tasks of other offices read as "not found".
      throw new HttpError(404, 'Task not found');
    }
    if (record.resource.status !== 'requested') {
      throw new HttpError(409, 'This task is already completed');
    }
    const claimRecord = await store.get('claims', record.state.claimId);
    if (!claimRecord || claimRecord.state.status !== 'active') {
      throw new HttpError(409, 'Cancelled claims cannot receive attachments');
    }
    if (claimRecord.state.cancelledItems.includes(record.state.sequence)) {
      throw new HttpError(409, 'Cancelled items cannot receive attachments');
    }

    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Body must be a single FHIR resource', {
        issueCode: 'invalid',
      });
    }
    if (typeof body.status !== 'string' || body.status === '') {
      throw new HttpError(400, 'The attachment resource requires a status', {
        issueCode: 'required',
      });
    }
    const expectedType =
      record.state.kind === 'questionnaire' ? 'QuestionnaireResponse' : 'DocumentReference';
    if (body.resourceType !== expectedType) {
      throw new HttpError(
        400,
        `This task requires a ${expectedType} (got ${String(body.resourceType)})`,
        { issueCode: 'invalid' },
      );
    }

    if (record.state.kind === 'questionnaire') {
      const reference = body.questionnaire?.reference;
      if (typeof reference !== 'string' || !reference.startsWith('Questionnaire/')) {
        throw new HttpError(
          400,
          'QuestionnaireResponse.questionnaire must reference Questionnaire/{id}',
          { issueCode: 'invalid' },
        );
      }
      const questionnaireId = reference.slice('Questionnaire/'.length);
      if (!isSafeId(questionnaireId)) {
        throw new HttpError(400, 'QuestionnaireResponse.questionnaire is not a valid id', {
          issueCode: 'invalid',
        });
      }
      const questionnaire = await store.get('questionnaires', questionnaireId);
      if (!questionnaire) {
        throw new HttpError(
          400,
          `Questionnaire ${questionnaireId} does not resolve (no DTR library entry for this TRN)`,
          { issueCode: 'invalid' },
        );
      }
      if (questionnaireId !== record.state.questionnaireId) {
        throw new HttpError(
          400,
          'QuestionnaireResponse does not answer the questionnaire this task requested',
          { issueCode: 'invalid' },
        );
      }
    } else {
      // Code tasks always carry their requested codings (built by $review).
      const loincRequested = record.state.requestedCodes.filter(
        (coding) => coding.system === LOINC_SYSTEM,
      );
      if (loincRequested.length > 0) {
        // Solicited document: its type must carry one of the requested
        // LOINC attachment codes.
        const typeCodings = Array.isArray(body.type?.coding) ? body.type.coding : [];
        const matched = typeCodings.some(
          (coding) =>
            coding.system === LOINC_SYSTEM &&
            loincRequested.some((request) => request.code === coding.code),
        );
        if (!matched) {
          throw new HttpError(
            400,
            'DocumentReference.type must carry one of the requested LOINC attachment codes',
            { issueCode: 'invalid' },
          );
        }
      }
      // PWK01-only tasks: no local expansion exists, so any
      // DocumentReference is accepted (documented deviation).
    }

    // Same id policy as the attachments $submit stamps: a client-provided
    // id is kept (references may name it); a missing id is generated so the
    // attachment is durably addressable.
    if (body.id === undefined) {
      body.id = fhirId();
    }
    claimRecord.state.attachments.push(body);
    await store.put('claims', claimRecord.id, claimRecord);

    record.resource.status = 'completed';
    record.state.submittedAt = nowIso();
    bumpVersion(record.resource);
    await store.put('tasks', record.id, record);

    await audit.record({
      actor: { sub: auth.account.id, role: auth.role },
      action: 'task.attachmentSubmitted',
      resourceType: 'Task',
      resourceId: record.id,
      outcome: 'success',
    });

    res.json(record.resource);
  } catch (error) {
    next(error);
  }
});

export default { path: '/Task', router };