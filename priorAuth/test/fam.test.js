// FAM — the additional-information flow (§ainfo-1..7). A $review that
// pends an item with "attachmentRequests" creates PAS Task profile
// resources (§ainfo-4): one Task per request type (§ainfo-7) — PWK01
// (X12 755), LOINC attachment codes, and the single 102089-0 questionnaire
// code whose TRN is the DTR context id (§ainfo-3/§ainfo-6). The provider
// completes tasks via $submit-attachment: the resource lands in the claim's
// attachments ($inquiry surfaces it) and the task flips to completed.
// Scope/ownership rules match every other claim-side surface (existence-
// hidden 404s, scope ceiling, office binding).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  EXTENSION_ITEM_TRACE_NUMBER,
  EXTENSION_SERVICE_LINE_NUMBER,
} from '../routes/fhir/fhir.service.js';
import {
  LOINC_SYSTEM,
  PASTEMP_CODES_SYSTEM,
  PROFILE_PAS_TASK,
  TASK_CODE_ATTACHMENT,
  TASK_CODE_QUESTIONNAIRE,
  X12_ATTACHMENT_REPORT_TYPE_SYSTEM,
} from '../routes/fhir/fam.service.js';
import {
  TRN_SYSTEM,
  buildInquiryBundle,
  buildSubmitBundle,
  bootApp,
  demoTokens,
  makeItem,
  request,
  submitParts,
} from './helpers.js';

// The seeded Questionnaire's id — the DTR context id stand-in (§ainfo-3).
const SEEDED_TRN = 'TRN-102089-0001';
const PAYER_IDENTIFIER = {
  system: 'http://example.org/fhir/payer-registry',
  value: 'PAYER-MERIDIAN',
};

let env;
let tokens;

before(async () => {
  env = await bootApp({ env: { PA_RATE_TOKEN_PER_MIN: '1000' } });
  tokens = await demoTokens(env.baseUrl);
});

after(async () => {
  await env.cleanup();
});

async function submitClaim(options = {}) {
  const bundle = buildSubmitBundle(options);
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);
  return submitParts(res.json).claim.id;
}

function review(claimId, body, token = tokens.meridian) {
  return request(env.baseUrl, `/fhir/R4/Claim/${claimId}/$review`, {
    token,
    method: 'POST',
    body,
  });
}

function pendedWith(attachmentRequests, sequence = 1) {
  return {
    items: [{ sequence, decision: 'pended', attachmentRequests }],
  };
}

// Tasks are scoped per claim in these tests (the store accumulates tasks
// from earlier tests in the file).
async function tasksForClaim(claimId, token = tokens.foster) {
  const res = await request(env.baseUrl, '/fhir/R4/Task', { token });
  assert.equal(res.status, 200);
  return res.json.entry
    .map((entry) => entry.resource)
    .filter((task) => task.reasonReference?.reference === `Claim/${claimId}`);
}

function inputOf(task, typeCode) {
  const input = task.input.find(
    (candidate) => candidate.type?.coding?.[0]?.code === typeCode,
  );
  assert.ok(input, `task must carry a ${typeCode} input`);
  return input;
}

function codingOf(input) {
  return input.valueCodeableConcept.coding[0];
}

const docRef = (loincCode) => ({
  resourceType: 'DocumentReference',
  status: 'current',
  type: { coding: [{ system: LOINC_SYSTEM, code: loincCode }] },
});

const questionnaireResponse = (questionnaireId) => ({
  resourceType: 'QuestionnaireResponse',
  status: 'completed',
  questionnaire: { reference: `Questionnaire/${questionnaireId}` },
});

test('a LOINC request creates a profile-task-shaped attachment Task (§ainfo-2/§ainfo-4)', async () => {
  const claimId = await submitClaim({ trn: 'TRN-LOINC-1' });
  const res = await review(claimId, pendedWith([{ code: '11526-1' }]));
  assert.equal(res.status, 200);

  const tasks = await tasksForClaim(claimId);
  assert.equal(tasks.length, 1);
  const task = tasks[0];
  assert.deepEqual(task.meta.profile, [PROFILE_PAS_TASK]);
  // identifier <- ClaimResponse.identifier[0] (the TRN).
  assert.deepEqual(task.identifier, [{ system: TRN_SYSTEM, value: 'TRN-LOINC-1' }]);
  assert.equal(task.status, 'requested');
  assert.equal(task.intent, 'order');
  assert.deepEqual(task.code.coding, [
    { system: PASTEMP_CODES_SYSTEM, code: TASK_CODE_ATTACHMENT },
  ]);
  assert.equal(task.for.reference, 'Patient/member-alice');
  // requester/owner represent the PAYER id (FAM narrative mapping table).
  assert.deepEqual(task.requester.identifier, PAYER_IDENTIFIER);
  assert.deepEqual(task.owner.identifier, PAYER_IDENTIFIER);
  assert.deepEqual(task.reasonCode.coding, [
    { system: PASTEMP_CODES_SYSTEM, code: 'priorAuthorization' },
  ]);
  assert.equal(task.reasonReference.reference, `Claim/${claimId}`);
  // The payer-url input points at this task's $submit-attachment endpoint.
  const payerUrl = inputOf(task, 'payer-url');
  assert.equal(
    payerUrl.valueUrl,
    `${env.baseUrl}/fhir/R4/Task/${task.id}/$submit-attachment`,
  );
  // attachments-needed carries the LOINC code + the service line.
  const needed = inputOf(task, 'attachments-needed');
  assert.deepEqual(needed.extension, [
    { url: EXTENSION_SERVICE_LINE_NUMBER, valuePositiveInt: 1 },
  ]);
  assert.deepEqual(codingOf(needed), { system: LOINC_SYSTEM, code: '11526-1' });
  assert.equal(task.input.length, 2, 'profile-task requires at least two inputs');
});

test('a 102089-0 request carries the claim TRN as the DTR context id (§ainfo-3/§ainfo-6)', async () => {
  const claimId = await submitClaim({ trn: SEEDED_TRN });
  // Strip the stored item's extension array entirely: the TRN resolver must
  // fall back to the header-level TRN even for extension-less items.
  const record = await env.store.get('claims', claimId);
  delete record.resource.item[0].extension;
  await env.store.put('claims', claimId, record);
  const res = await review(claimId, pendedWith([{ code: '102089-0' }]));
  assert.equal(res.status, 200);

  const [task] = await tasksForClaim(claimId);
  assert.deepEqual(task.code.coding, [
    { system: PASTEMP_CODES_SYSTEM, code: TASK_CODE_QUESTIONNAIRE },
  ]);
  const context = inputOf(task, 'questionnaire-context');
  assert.equal(context.valueString, SEEDED_TRN);
  assert.deepEqual(context.extension, [
    { url: EXTENSION_SERVICE_LINE_NUMBER, valuePositiveInt: 1 },
  ]);

  // The seeded Questionnaire is retrievable by its TRN key.
  const questionnaire = await request(env.baseUrl, `/fhir/R4/Questionnaire/${SEEDED_TRN}`, {
    token: tokens.foster,
  });
  assert.equal(questionnaire.status, 200);
  assert.equal(questionnaire.json.resourceType, 'Questionnaire');
});

test('an item-level itemTraceNumber wins over the claim-level TRN', async () => {
  const bundle = buildSubmitBundle({ trn: 'TRN-HEADER-9' });
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.item = [
    makeItem({
      extensions: [
        {
          url: EXTENSION_ITEM_TRACE_NUMBER,
          valueIdentifier: { system: TRN_SYSTEM, value: SEEDED_TRN },
        },
      ],
    }),
  ];
  const res = await request(env.baseUrl, '/fhir/R4/Claim/$submit', {
    token: tokens.foster,
    method: 'POST',
    body: bundle,
  });
  assert.equal(res.status, 201);
  const claimId = submitParts(res.json).claim.id;

  const reviewRes = await review(claimId, pendedWith([{ code: '102089-0' }]));
  assert.equal(reviewRes.status, 200);
  const [task] = await tasksForClaim(claimId);
  assert.equal(inputOf(task, 'questionnaire-context').valueString, SEEDED_TRN);
});

test('a PWK01 request creates an attachment Task with the X12 coding', async () => {
  const claimId = await submitClaim();
  const res = await review(
    claimId,
    pendedWith([{ system: X12_ATTACHMENT_REPORT_TYPE_SYSTEM, code: '15' }]),
  );
  assert.equal(res.status, 200);
  const [task] = await tasksForClaim(claimId);
  assert.deepEqual(task.code.coding, [
    { system: PASTEMP_CODES_SYSTEM, code: TASK_CODE_ATTACHMENT },
  ]);
  assert.deepEqual(codingOf(inputOf(task, 'attachments-needed')), {
    system: X12_ATTACHMENT_REPORT_TYPE_SYSTEM,
    code: '15',
  });
});

test('a request display rides through to the Task coding', async () => {
  const claimId = await submitClaim({ trn: 'TRN-DISP-1' });
  const res = await review(
    claimId,
    pendedWith([{ code: '11526-1', display: 'Pathology study' }]),
  );
  assert.equal(res.status, 200);
  const [task] = await tasksForClaim(claimId);
  assert.deepEqual(codingOf(inputOf(task, 'attachments-needed')), {
    system: LOINC_SYSTEM,
    code: '11526-1',
    display: 'Pathology study',
  });
});

test('§ainfo-7: one Task per request type (PWK01, LOINC, questionnaire)', async () => {
  const claimId = await submitClaim();
  const res = await review(
    claimId,
    pendedWith([
      { code: '34117-2' },
      { system: X12_ATTACHMENT_REPORT_TYPE_SYSTEM, code: '15' },
      { code: '102089-0' },
    ]),
  );
  assert.equal(res.status, 200);
  const tasks = await tasksForClaim(claimId);
  assert.equal(tasks.length, 3);
  const codeTasks = tasks.filter(
    (task) => task.code.coding[0].code === TASK_CODE_ATTACHMENT,
  );
  const questionnaireTasks = tasks.filter(
    (task) => task.code.coding[0].code === TASK_CODE_QUESTIONNAIRE,
  );
  assert.equal(codeTasks.length, 2);
  assert.equal(questionnaireTasks.length, 1);
  // Every task is line-bound and payer-addressed.
  for (const task of tasks) {
    assert.ok(inputOf(task, 'payer-url').valueUrl.includes('/$submit-attachment'));
    assert.deepEqual(task.identifier, tasks[0].identifier);
  }
});

test('invalid attachment requests are rejected before any decision lands', async () => {
  const claimId = await submitClaim({ trn: 'TRN-BAD-1' });
  const cases = [
    ['attachmentRequests on approve', { items: [{ sequence: 1, decision: 'approve', attachmentRequests: [{ code: '11526-1' }] }] }],
    ['unknown LOINC code', pendedWith([{ code: '99999-9' }])],
    ['unsupported system', pendedWith([{ system: 'http://example.org/codes', code: '11526-1' }])],
    ['102089-0 outside LOINC', pendedWith([{ system: X12_ATTACHMENT_REPORT_TYPE_SYSTEM, code: '102089-0' }])],
    ['duplicate request', pendedWith([{ code: '11526-1' }, { code: '11526-1' }])],
    ['top-level attachmentRequests', { decision: 'pended', attachmentRequests: [{ code: '11526-1' }] }],
    ['empty attachmentRequests', pendedWith([])],
    ['request without code', pendedWith([{ system: LOINC_SYSTEM }])],
  ];
  for (const [name, body] of cases) {
    const res = await review(claimId, body);
    assert.equal(res.status, 400, `${name} must 400`);
  }
  // The claim is untouched: still pended, no tasks created.
  assert.equal((await tasksForClaim(claimId)).length, 0);
});

test('$submit-attachment completes a code task and the attachment surfaces in $inquiry', async () => {
  const claimId = await submitClaim({ trn: 'TRN-SUBMIT-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);

  const res = await request(
    env.baseUrl,
    `/fhir/R4/Task/${task.id}/$submit-attachment`,
    { token: tokens.foster, method: 'POST', body: docRef('11526-1') },
  );
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'completed');
  assert.match(res.json.id, /^[0-9a-f-]{36}$/);

  // The task read reflects completion + the version bump.
  const read = await request(env.baseUrl, `/fhir/R4/Task/${task.id}`, {
    token: tokens.foster,
  });
  assert.equal(read.status, 200);
  assert.equal(read.json.status, 'completed');
  assert.equal(read.json.meta.versionId, '2');
  assert.ok(read.headers.get('etag'), 'read must expose an ETag');

  // The document is now one of the claim's attachments.
  const inquiry = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: buildInquiryBundle([claimId]),
  });
  assert.equal(inquiry.status, 200);
  const documents = inquiry.json.entry
    .map((entry) => entry.resource)
    .filter((resource) => resource.resourceType === 'DocumentReference');
  assert.equal(documents.length, 1);
  assert.deepEqual(documents[0].type.coding, [{ system: LOINC_SYSTEM, code: '11526-1' }]);

  // A completed task cannot take another attachment.
  const again = await request(
    env.baseUrl,
    `/fhir/R4/Task/${task.id}/$submit-attachment`,
    { token: tokens.foster, method: 'POST', body: docRef('11526-1') },
  );
  assert.equal(again.status, 409);
});

test('a code task requires the document to carry a requested LOINC code', async () => {
  const claimId = await submitClaim({ trn: 'TRN-SUBMIT-2' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);
  const url = `/fhir/R4/Task/${task.id}/$submit-attachment`;

  const wrong = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('34117-2'),
  });
  assert.equal(wrong.status, 400);

  const noType = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: { resourceType: 'DocumentReference', status: 'current' },
  });
  assert.equal(noType.status, 400);

  // Failures leave the task open: the requested document still completes it.
  const ok = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(ok.status, 200);
});

test('a PWK01 task accepts any DocumentReference (no local 755 expansion)', async () => {
  const claimId = await submitClaim({ trn: 'TRN-PWK-1' });
  await review(
    claimId,
    pendedWith([{ system: X12_ATTACHMENT_REPORT_TYPE_SYSTEM, code: '15' }]),
  );
  const [task] = await tasksForClaim(claimId);
  const res = await request(
    env.baseUrl,
    `/fhir/R4/Task/${task.id}/$submit-attachment`,
    { token: tokens.foster, method: 'POST', body: docRef('34117-2') },
  );
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'completed');
});

test('a questionnaire task requires the matching QuestionnaireResponse', async () => {
  const claimId = await submitClaim({ trn: SEEDED_TRN });
  await review(claimId, pendedWith([{ code: '102089-0' }]));
  const [task] = await tasksForClaim(claimId);
  const url = `/fhir/R4/Task/${task.id}/$submit-attachment`;

  const noReference = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: { resourceType: 'QuestionnaireResponse', status: 'completed' },
  });
  assert.equal(noReference.status, 400);

  const unsafeReference = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      questionnaire: { reference: 'Questionnaire/..' },
    },
  });
  assert.equal(unsafeReference.status, 400);

  const unknown = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: questionnaireResponse('QRN-DOES-NOT-EXIST'),
  });
  assert.equal(unknown.status, 400, 'an unresolvable TRN key must 400');

  // A second questionnaire in the library, but NOT the one this task asked
  // for (its TRN differs) — the mismatch branch.
  await env.store.put('questionnaires', 'QRN-OTHER-TRN', {
    resourceType: 'Questionnaire',
    id: 'QRN-OTHER-TRN',
    status: 'active',
    title: 'Other Library Questionnaire',
    item: [{ linkId: 'q1', type: 'string' }],
  });
  const mismatched = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: questionnaireResponse('QRN-OTHER-TRN'),
  });
  assert.equal(mismatched.status, 400);

  const wrongKind = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(wrongKind.status, 400);

  const ok = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: questionnaireResponse(SEEDED_TRN),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, 'completed');
});

test('$submit-attachment enforces scope, office ownership, and claim state', async () => {
  const claimId = await submitClaim({ trn: 'TRN-SCOPE-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);
  const url = `/fhir/R4/Task/${task.id}/$submit-attachment`;

  // Members are not on the FAM channel.
  const memberRead = await request(env.baseUrl, '/fhir/R4/Task', { token: tokens.alice });
  assert.equal(memberRead.status, 403);
  // Payers cannot submit attachments (no pa.submit).
  const payerSubmit = await request(env.baseUrl, url, {
    token: tokens.meridian,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(payerSubmit.status, 403);
  // Another office's provider: existence-hidden 404 on both surfaces.
  const otherOffice = await request(env.baseUrl, `/fhir/R4/Task/${task.id}`, {
    token: tokens.raman,
  });
  assert.equal(otherOffice.status, 404);
  const otherOfficeSubmit = await request(env.baseUrl, url, {
    token: tokens.raman,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(otherOfficeSubmit.status, 404);
  // Same-office colleagues see the task (office-level entitlement).
  const colleague = await request(env.baseUrl, `/fhir/R4/Task/${task.id}`, {
    token: tokens.alvarez,
  });
  assert.equal(colleague.status, 200);
  // The payer sees the tasks it created.
  const payerTasks = await tasksForClaim(claimId, tokens.meridian);
  assert.equal(payerTasks.length, 1);

  // A cancelled claim refuses attachments.
  const record = await env.store.get('claims', claimId);
  record.state.status = 'cancelled';
  await env.store.put('claims', claimId, record);
  const cancelled = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(cancelled.status, 409);
});

test('a cancelled service line refuses attachments', async () => {
  const claimId = await submitClaim({ trn: 'TRN-CANCEL-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);
  const record = await env.store.get('claims', claimId);
  record.state.cancelledItems = [1];
  await env.store.put('claims', claimId, record);
  const res = await request(
    env.baseUrl,
    `/fhir/R4/Task/${task.id}/$submit-attachment`,
    { token: tokens.foster, method: 'POST', body: docRef('11526-1') },
  );
  assert.equal(res.status, 409);
});

test('task search: status and for filters, malformed params 400', async () => {
  const claimId = await submitClaim({ trn: 'TRN-SEARCH-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);

  const requested = await request(env.baseUrl, '/fhir/R4/Task?status=requested', {
    token: tokens.foster,
  });
  assert.equal(requested.status, 200);
  assert.ok(
    requested.json.entry.some((entry) => entry.resource.id === task.id),
    'the fresh task must appear under status=requested',
  );

  await request(
    env.baseUrl,
    `/fhir/R4/Task/${task.id}/$submit-attachment`,
    { token: tokens.foster, method: 'POST', body: docRef('11526-1') },
  );
  const completed = await request(env.baseUrl, '/fhir/R4/Task?status=completed', {
    token: tokens.foster,
  });
  assert.ok(
    completed.json.entry.some((entry) => entry.resource.id === task.id),
    'the completed task must appear under status=completed',
  );
  const requestedAfter = await request(env.baseUrl, '/fhir/R4/Task?status=requested', {
    token: tokens.foster,
  });
  assert.ok(
    !requestedAfter.json.entry.some((entry) => entry.resource.id === task.id),
    'a completed task must leave the requested bucket',
  );

  const forMine = await request(env.baseUrl, '/fhir/R4/Task?for=member-alice', {
    token: tokens.foster,
  });
  assert.ok(
    forMine.json.entry.some((entry) => entry.resource.id === task.id),
    '?for=member-alice must match the task',
  );
  const forOther = await request(env.baseUrl, '/fhir/R4/Task?for=Patient/member-omar', {
    token: tokens.foster,
  });
  assert.ok(
    !forOther.json.entry.some((entry) => entry.resource.id === task.id),
    '?for=member-omar must not match',
  );

  const traversal = await request(env.baseUrl, '/fhir/R4/Task?for=Patient/..', {
    token: tokens.foster,
  });
  assert.equal(traversal.status, 400);
  const repeated = await request(env.baseUrl, '/fhir/R4/Task?status=a&status=b', {
    token: tokens.foster,
  });
  assert.equal(repeated.status, 400);
  const repeatedFor = await request(env.baseUrl, '/fhir/R4/Task?for=a&for=b', {
    token: tokens.foster,
  });
  assert.equal(repeatedFor.status, 400);
});

test('task and questionnaire reads hide unsafe/unknown ids', async () => {
  const unsafe = await request(env.baseUrl, '/fhir/R4/Task/..', { token: tokens.foster });
  assert.equal(unsafe.status, 404);
  const unknown = await request(env.baseUrl, '/fhir/R4/Task/does-not-exist', {
    token: tokens.foster,
  });
  assert.equal(unknown.status, 404);

  const memberQuestionnaire = await request(
    env.baseUrl,
    `/fhir/R4/Questionnaire/${SEEDED_TRN}`,
    { token: tokens.alice },
  );
  assert.equal(memberQuestionnaire.status, 403);
  const unknownQuestionnaire = await request(
    env.baseUrl,
    '/fhir/R4/Questionnaire/QRN-NOPE',
    { token: tokens.foster },
  );
  assert.equal(unknownQuestionnaire.status, 404);
  const unsafeQuestionnaire = await request(
    env.baseUrl,
    '/fhir/R4/Questionnaire/..',
    { token: tokens.foster },
  );
  assert.equal(unsafeQuestionnaire.status, 404);
  // Payer reviewers may read the questionnaire library too.
  const payer = await request(
    env.baseUrl,
    `/fhir/R4/Questionnaire/${SEEDED_TRN}`,
    { token: tokens.meridian },
  );
  assert.equal(payer.status, 200);
});

test('route id guards reject non-FHIR ids', async () => {
  // 'inv@lid' is a legal URL-path segment but not a legal FHIR id, so it
  // reaches the routes (a bare '..' segment is normalized away by the URL
  // parser before routing — covered in the test above).
  const taskRead = await request(env.baseUrl, '/fhir/R4/Task/inv@lid', {
    token: tokens.foster,
  });
  assert.equal(taskRead.status, 404);
  const taskSubmit = await request(
    env.baseUrl,
    '/fhir/R4/Task/inv@lid/$submit-attachment',
    { token: tokens.foster, method: 'POST', body: docRef('11526-1') },
  );
  assert.equal(taskSubmit.status, 404);
  const questionnaire = await request(env.baseUrl, '/fhir/R4/Questionnaire/inv@lid', {
    token: tokens.foster,
  });
  assert.equal(questionnaire.status, 404);
});

test('$submit-attachment rejects malformed bodies', async () => {
  const claimId = await submitClaim({ trn: 'TRN-BODY-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);
  const url = `/fhir/R4/Task/${task.id}/$submit-attachment`;

  const arrayBody = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: [docRef('11526-1')],
  });
  assert.equal(arrayBody.status, 400);
  const nullBody = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: null,
  });
  assert.equal(nullBody.status, 400);
  const noStatus = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: { resourceType: 'DocumentReference' },
  });
  assert.equal(noStatus.status, 400);

  // Rejected bodies leave the task open.
  const ok = await request(env.baseUrl, url, {
    token: tokens.foster,
    method: 'POST',
    body: docRef('11526-1'),
  });
  assert.equal(ok.status, 200);
});

test('a client-provided attachment id is preserved', async () => {
  const claimId = await submitClaim({ trn: 'TRN-ID-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId);
  const res = await request(
    env.baseUrl,
    `/fhir/R4/Task/${task.id}/$submit-attachment`,
    { token: tokens.foster, method: 'POST', body: { ...docRef('11526-1'), id: 'doc-custom-1' } },
  );
  assert.equal(res.status, 200);
  const inquiry = await request(env.baseUrl, '/fhir/R4/Claim/$inquiry', {
    token: tokens.foster,
    method: 'POST',
    body: buildInquiryBundle([claimId]),
  });
  const documents = inquiry.json.entry
    .map((entry) => entry.resource)
    .filter((resource) => resource.resourceType === 'DocumentReference');
  assert.ok(
    documents.some((doc) => doc.id === 'doc-custom-1'),
    'the client-provided id must survive',
  );
});

test('task search paginates with _count and follows the cursor', async () => {
  // By this point the office owns several tasks from earlier tests.
  const first = await request(env.baseUrl, '/fhir/R4/Task?_count=1', {
    token: tokens.foster,
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.entry.length, 1);
  assert.equal(first.json.link?.[0]?.relation, 'next');
  const nextUrl = new URL(first.json.link[0].url);
  const second = await request(env.baseUrl, `${nextUrl.pathname}${nextUrl.search}`, {
    token: tokens.foster,
  });
  assert.equal(second.status, 200);
  assert.ok(second.json.entry.length >= 1);
});

test('a payer only sees the tasks it created', async () => {
  const claimId = await submitClaim({ trn: 'TRN-PAYERVIS-1' });
  await review(claimId, pendedWith([{ code: '11526-1' }]));
  const [task] = await tasksForClaim(claimId, tokens.meridian);
  assert.ok(task, 'meridian must see its own task');

  // Re-point the task at another payer: it leaves meridian's view.
  const record = await env.store.get('tasks', task.id);
  record.state.payerOrgId = 'org-cascade';
  await env.store.put('tasks', task.id, record);
  assert.equal((await tasksForClaim(claimId, tokens.meridian)).length, 0);
  record.state.payerOrgId = 'org-meridian';
  await env.store.put('tasks', task.id, record);
  assert.equal((await tasksForClaim(claimId, tokens.meridian)).length, 1);
});

test('a payer without an identifier yields tasks without requester/owner', async () => {
  const claimId = await submitClaim({ trn: 'TRN-NOIDENT-1' });
  const org = await env.store.get('organizations', 'org-meridian');
  const identifier = org.identifier;
  delete org.identifier;
  await env.store.put('organizations', 'org-meridian', org);
  try {
    const res = await review(claimId, pendedWith([{ code: '11526-1' }]));
    assert.equal(res.status, 200);
    const [task] = await tasksForClaim(claimId);
    // The profile does not require requester/owner; omit them cleanly.
    assert.equal(task.requester, undefined);
    assert.equal(task.owner, undefined);
  } finally {
    org.identifier = identifier;
    await env.store.put('organizations', 'org-meridian', org);
  }
});