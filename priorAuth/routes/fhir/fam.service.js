// FAM — the additional-information flow (§ainfo-1..7 of the Da Vinci PAS
// IG). When a payer reviewer pends a claim with attachment requests, the
// server translates each request type into PAS Task profile resources
// (§ainfo-4): one Task per request type (§ainfo-7) — PWK01 codes, LOINC
// attachment codes, and the 102089-0 questionnaire request each get their
// own Task.
//
// The tasks are the example's stand-in for the CDex workflow: they carry
// everything a documentation-assembly service needs (payer endpoint, the
// service line via the paLineNumber extension, the requested codes or the
// TRN that stands in for the DTR context id — §ainfo-3/§ainfo-6). The
// provider completes them through $submit-attachment (routes/fhir/routes/
// 36-task.js), which appends the resource to the claim's attachments and
// flips the Task to completed.

import { publicBaseUrl } from '../../lib/config.js';
import { HttpError } from '../../lib/errors.js';
import {
  EXTENSION_ITEM_TRACE_NUMBER,
  EXTENSION_SERVICE_LINE_NUMBER,
  fhirId,
  nowIso,
} from './fhir.service.js';

export const PASTEMP_CODES_SYSTEM =
  'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes';
export const PROFILE_PAS_TASK =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-task';

// Task.code values (ValueSet-PASTaskCodes, required binding).
export const TASK_CODE_ATTACHMENT = 'attachment-request-code';
export const TASK_CODE_QUESTIONNAIRE = 'attachment-request-questionnaire';
// Task.reasonCode is pattern-fixed (§ainfo-4 / the profile).
export const REASON_PRIOR_AUTHORIZATION = 'priorAuthorization';

// Task.input slice type codes.
export const INPUT_PAYER_URL = 'payer-url';
export const INPUT_ATTACHMENTS_NEEDED = 'attachments-needed';
export const INPUT_QUESTIONNAIRE_CONTEXT = 'questionnaire-context';

export const LOINC_SYSTEM = 'http://loinc.org';
// §ainfo-2/§ainfo-3: the single LOINC code that switches a request to the
// questionnaire path; the associated TRN is the DTR context id.
export const QUESTIONNAIRE_REQUEST_CODE = '102089-0';
// §ainfo-2(1): PWK01 attachment report type codes (X12 005010 element 755).
// The IG's ValueSet-pas-pwk01-attachment-report-type-code ships only a
// system include with NO expansion, so membership cannot be validated
// offline — the system is enforced, the code is shape-only (same discipline
// as the other X12 bindings in this example; see conformance-matrix.md).
export const X12_ATTACHMENT_REPORT_TYPE_SYSTEM = 'https://codesystem.x12.org/005010/755';

// ValueSet-pas-loinc-attachment-codes (Attachments – LOINC), shipped in full
// by the IG package — so, unlike the X12 bindings, this one CAN be enforced
// offline and is.
export const ATTACHMENT_LOINC_CODES = new Set([
  '101657-5', '103567-4', '103595-5', '103596-3', '103597-1', '11485-0', '11488-4', '11502-2',
  '11503-0', '11504-8', '11506-3', '11514-7', '11515-4', '11516-2', '11517-0', '11518-8',
  '11519-6', '11520-4', '11521-2', '11526-1', '15508-5', '18594-2', '18682-5', '18748-4',
  '18761-7', '18776-5', '18823-5', '18824-3', '18825-0', '18826-8', '18842-5', '19002-5',
  '19003-3', '28011-5', '28570-0', '28629-4', '28633-6', '29206-0', '34117-2', '34133-9',
  '46212-7', '47420-5', '52027-0', '52028-8', '52029-6', '52030-4', '52031-2', '52032-0',
  '52033-8', '52034-6', '52035-3', '52036-1', '52037-9', '52038-7', '52039-5', '52040-3',
  '52041-1', '52042-9', '52043-7', '52044-5', '52045-2', '52046-0', '52047-8', '52048-6',
  '52049-4', '52050-2', '52051-0', '52052-8', '52053-6', '52054-4', '52055-1', '52056-9',
  '52057-7', '52058-5', '52059-3', '52060-1', '52061-9', '52062-7', '52063-5', '52064-3',
  '52065-0', '52066-8', '52067-6', '52068-4', '52069-2', '52070-0', '52071-8', '52072-6',
  '52073-4', '52075-9', '52184-9', '52459-5', '53242-4', '53243-2', '53244-0', '53245-7',
  '53246-5', '53247-3', '57073-9', '57133-1', '57828-6', '67796-3', '74030-8', '74156-1',
  '76641-0', '77600-5', '77601-3', '80405-4', '80565-5', '80785-9', '80792-5', '94093-2',
  '94118-7',
]);

// Normalize one attachment request from the $review body. `system` is
// optional and defaults to LOINC (the HI-segment attachment codes).
export function normalizeAttachmentRequest(request) {
  const system = request.system ?? LOINC_SYSTEM;
  if (system !== LOINC_SYSTEM && system !== X12_ATTACHMENT_REPORT_TYPE_SYSTEM) {
    throw new HttpError(
      400,
      `Attachment request system "${system}" is not supported (LOINC or X12 755 only)`,
      { issueCode: 'invalid' },
    );
  }
  return { system, code: request.code, display: request.display };
}

// Group normalized requests into the three §ainfo-7 request types. Throws
// 400 for codes this example cannot serve (unknown LOINC codes; 102089-0
// from a non-LOINC system). The §ainfo-2(3) "single 102089-0" rule is
// enforced structurally: the route dedupes (system, code) pairs, and
// 102089-0 is only valid in the LOINC system — so at most one questionnaire
// request can ever reach this point.
export function groupAttachmentRequests(requests) {
  const pwk01 = [];
  const loinc = [];
  let questionnaire = false;
  for (const request of requests) {
    if (request.code === QUESTIONNAIRE_REQUEST_CODE) {
      if (request.system !== LOINC_SYSTEM) {
        throw new HttpError(
          400,
          '102089-0 is a LOINC code and must not be sent in another system',
          { issueCode: 'invalid' },
        );
      }
      questionnaire = true;
    } else if (request.system === LOINC_SYSTEM) {
      if (!ATTACHMENT_LOINC_CODES.has(request.code)) {
        throw new HttpError(
          400,
          `LOINC code ${request.code} is not in the PAS attachment value set`,
          { issueCode: 'invalid' },
        );
      }
      loinc.push(request);
    } else {
      // X12 755 (PWK01): no local expansion exists, so membership is not
      // checked (documented deviation).
      pwk01.push(request);
    }
  }
  return { pwk01, loinc, questionnaire };
}

// §ainfo-3/§ainfo-6: the TRN associated with the 102089-0 request is the
// DTR context id. The IG maps the questionnaire-context input to the
// Claim.item itemTraceNumber extension (line level), falling back to the
// claim-level TRN (header level — §ainfo-3 allows either).
export function resolveQuestionnaireTrn(claimResource, sequence) {
  const item = claimResource.item.find((entry) => entry.sequence === sequence);
  const traceExtension = (item.extension ?? []).find(
    (extension) => extension.url === EXTENSION_ITEM_TRACE_NUMBER,
  );
  if (traceExtension) {
    // Shape guaranteed by $submit validation (system+value required).
    return traceExtension.valueIdentifier.value;
  }
  // Header-level TRN (§ainfo-3 allows header or line level). Claim
  // validation guarantees 1-2 identifiers, each with system+value.
  return claimResource.identifier[0].value;
}

// Build one FAM Task (§ainfo-4/§ainfo-7), shaped after the IG's
// Task-AdditionalInformationTaskExample and the profile-task mapping table:
//   identifier            <- ClaimResponse.identifier[0] (the TRN)
//   requester/owner       <- the payer's identifier (ClaimResponse.insurer
//                            resolves to the payer Organization)
//   for                   <- the claim's patient
//   reasonReference       <- the claim (ClaimResponse.request)
//   input payer-url       <- this server's $submit-attachment endpoint
//   input attachments-needed / questionnaire-context (+ paLineNumber)
// `taskCode` is TASK_CODE_ATTACHMENT or TASK_CODE_QUESTIONNAIRE; code tasks
// carry `attachments` (the requested codings), the questionnaire task the
// resolved `trn`.
export function buildFamTask({
  claimRecord,
  responseRecord,
  payerIdentifier,
  sequence,
  taskCode,
  attachments = [],
  trn,
}) {
  const id = fhirId();
  const task = {
    resourceType: 'Task',
    id,
    meta: { versionId: '1', lastUpdated: nowIso(), profile: [PROFILE_PAS_TASK] },
    // Claim validation guarantees 1-2 identifiers (the CR copies them) and
    // a patient reference, so both are read directly.
    identifier: [{ ...responseRecord.resource.identifier[0] }],
    status: 'requested',
    intent: 'order',
    code: {
      coding: [{ system: PASTEMP_CODES_SYSTEM, code: taskCode }],
    },
    for: { ...claimRecord.resource.patient },
    reasonCode: {
      coding: [{ system: PASTEMP_CODES_SYSTEM, code: REASON_PRIOR_AUTHORIZATION }],
    },
    reasonReference: { reference: `Claim/${claimRecord.id}` },
    input: [
      {
        type: {
          coding: [{ system: PASTEMP_CODES_SYSTEM, code: INPUT_PAYER_URL }],
        },
        valueUrl: `${publicBaseUrl()}/fhir/R4/Task/${id}/$submit-attachment`,
      },
    ],
  };
  if (payerIdentifier) {
    // The narrative (FAM page) is explicit: requester.identifier and
    // owner.identifier represent the PAYER id. (The profile's element
    // shorts say "Provider ID" — an IG inconsistency; the narrative and
    // the mapping table win. Documented in the README.)
    task.requester = { identifier: { ...payerIdentifier } };
    task.owner = { identifier: { ...payerIdentifier } };
  }
  const lineExtension = () => [
    { url: EXTENSION_SERVICE_LINE_NUMBER, valuePositiveInt: sequence },
  ];
  if (taskCode === TASK_CODE_QUESTIONNAIRE) {
    task.input.push({
      extension: lineExtension(),
      type: {
        coding: [{ system: PASTEMP_CODES_SYSTEM, code: INPUT_QUESTIONNAIRE_CONTEXT }],
      },
      valueString: trn,
    });
  } else {
    for (const attachment of attachments) {
      const coding = { system: attachment.system, code: attachment.code };
      if (attachment.display) {
        coding.display = attachment.display;
      }
      task.input.push({
        extension: lineExtension(),
        type: {
          coding: [{ system: PASTEMP_CODES_SYSTEM, code: INPUT_ATTACHMENTS_NEEDED }],
        },
        valueCodeableConcept: { coding: [coding] },
      });
    }
  }
  return task;
}

// The FAM store record wrapper: the Task resource plus the bookkeeping the
// routes need (scope, completion state). Kept here so 35-review.js and
// 36-task.js build records identically.
export function buildFamTaskRecord(
  task,
  { payerOrgId, officeId, memberId, claimId, sequence, kind, requestedCodes, questionnaireId },
) {
  return {
    id: task.id,
    resource: task,
    state: {
      payerOrgId,
      officeId,
      memberId,
      claimId,
      sequence,
      kind,
      // Codes requested on a `code` task (validation surface for
      // $submit-attachment); null on questionnaire tasks.
      requestedCodes: kind === 'code' ? requestedCodes : null,
      questionnaireId: kind === 'questionnaire' ? questionnaireId : null,
      submittedAt: null,
      createdAt: nowIso(),
    },
  };
}

export default {
  PASTEMP_CODES_SYSTEM,
  PROFILE_PAS_TASK,
  TASK_CODE_ATTACHMENT,
  TASK_CODE_QUESTIONNAIRE,
  REASON_PRIOR_AUTHORIZATION,
  INPUT_PAYER_URL,
  INPUT_ATTACHMENTS_NEEDED,
  INPUT_QUESTIONNAIRE_CONTEXT,
  LOINC_SYSTEM,
  QUESTIONNAIRE_REQUEST_CODE,
  X12_ATTACHMENT_REPORT_TYPE_SYSTEM,
  ATTACHMENT_LOINC_CODES,
  normalizeAttachmentRequest,
  groupAttachmentRequests,
  resolveQuestionnaireTrn,
  buildFamTask,
  buildFamTaskRecord,
};