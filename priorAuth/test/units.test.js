// Pure unit tests for library plugins and middleware — no HTTP server.
// Environment is set BEFORE the dynamic imports because plugins/store.js
// seeds (and encrypts) at import time.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-units-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.PA_ENC_KEY = randomBytes(32).toString('base64');
process.env.NODE_ENV = 'test';
process.env.SCRYPT_N = '4096';

const fhir = await import('../routes/fhir/fhir.service.js');
const pas = await import('../routes/fhir/pas.service.js');
const errorsLib = await import('../lib/errors.js');
const config = await import('../lib/config.js');
const { validateSubmitBundle } = await import('../routes/fhir/validate-bundle.service.js');
const cryptoLib = await import('../plugins/crypto.js');
const identity = (await import('../plugins/identity.js')).default;
const passwords = await import('../plugins/passwords.js');
const { AuditLog } = await import('../plugins/audit.js');
const { subscriptionOrgIdentifiers } = (await import('../routes/fhir/notify.service.js')).default;
const accessLogger = (await import('../middleware/00-access-logger.js')).default;
const rateLimit = (await import('../middleware/30-rate-limit.js')).default;
const notFound = (await import('../middleware/80-not-found.js')).default;
const mainErrors = (await import('../middleware/90-errors.js')).default;
const fhirErrors = (await import('../routes/fhir/middleware/90-errors.js')).default;
const { buildSubmitBundle, SUPPORTING_INFO_CATEGORY, UUIDS, MEMBER_ID_SYSTEM } = await import('./helpers.js');

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function mockRes() {
  return {
    headersSent: false,
    writableEnded: false,
    statusCode: null,
    contentType: null,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(value) {
      this.contentType = value;
      return this;
    },
    send(value) {
      this.body = value;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
  };
}

// --- routes/fhir/fhir.service.js ----------------------------------------------------------

test('fhir.js: id, time, meta, and reference helpers', () => {
  assert.match(fhir.fhirId(), /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(fhir.nowIso())));
  const stamped = fhir.meta(3);
  assert.equal(stamped.versionId, '3');
  assert.ok(!Number.isNaN(Date.parse(stamped.lastUpdated)));
  assert.equal(fhir.meta(3, '2020-01-01T00:00:00.000Z').lastUpdated, '2020-01-01T00:00:00.000Z');
  assert.deepEqual(fhir.reference('Patient', 'member-alice'), {
    reference: 'Patient/member-alice',
  });
  assert.deepEqual(fhir.reference('Organization', 'org-x'), { reference: 'Organization/org-x' });
});

test('fhir.js: etag and If-Match helpers', () => {
  // ETag is built from meta.versionId; missing meta defaults to version 1.
  assert.equal(fhir.etagFor({ meta: { versionId: '3' } }), 'W/"3"');
  assert.equal(fhir.etagFor({}), 'W/"1"');
  assert.equal(fhir.etagFor(undefined), 'W/"1"');

  const v3 = { meta: { versionId: '3' } };
  // Absent or blank headers: optional semantics, always allowed.
  assert.equal(fhir.ifMatchMatches(undefined, v3), true);
  assert.equal(fhir.ifMatchMatches('   ', v3), true);
  // Every accepted spelling of version 3.
  assert.equal(fhir.ifMatchMatches('W/"3"', v3), true);
  assert.equal(fhir.ifMatchMatches('"3"', v3), true);
  assert.equal(fhir.ifMatchMatches('3', v3), true);
  assert.equal(fhir.ifMatchMatches('W/"1", W/"3"', v3), true);
  assert.equal(fhir.ifMatchMatches('*', v3), true);
  // Mismatches.
  assert.equal(fhir.ifMatchMatches('W/"4"', v3), false);
  assert.equal(fhir.ifMatchMatches('"2"', v3), false);
  assert.equal(fhir.ifMatchMatches('4', v3), false);
  assert.equal(fhir.ifMatchMatches('W/"1", W/"2"', v3), false);
  // A resource without meta is compared against version 1.
  assert.equal(fhir.ifMatchMatches('W/"1"', {}), true);
  assert.equal(fhir.ifMatchMatches('W/"2"', {}), false);
});

test('fhir.js: mapReferences rewrites Reference strings deep inside a resource', () => {
  const condition = {
    resourceType: 'Condition',
    subject: { reference: 'urn:uuid:abc', display: 'Alice' },
    context: [{ reference: 'urn:uuid:def' }, { reference: 'keep-me' }],
    nested: { list: [{ deeper: { reference: 'urn:uuid:abc' } }] },
  };
  const mapped = fhir.mapReferences(condition, (ref) =>
    ref === 'urn:uuid:abc' ? 'Patient/member-alice' : undefined,
  );
  // In place, and returned for chaining.
  assert.equal(mapped, condition);
  assert.equal(condition.subject.reference, 'Patient/member-alice');
  assert.equal(condition.subject.display, 'Alice');
  // Non-matching references and unmappable mapper results are left alone.
  assert.equal(condition.context[0].reference, 'urn:uuid:def');
  assert.equal(condition.context[1].reference, 'keep-me');
  assert.equal(condition.nested.list[0].deeper.reference, 'Patient/member-alice');
  // An empty-string mapping never clobbers a reference.
  fhir.mapReferences(condition, () => '');
  assert.equal(condition.subject.reference, 'Patient/member-alice');
  // Top-level arrays and primitives are walked without error.
  const list = fhir.mapReferences([{ reference: 'a' }, 7, null], (ref) => ref.toUpperCase());
  assert.deepEqual(list, [{ reference: 'A' }, 7, null]);
});

test('fhir.js: extension builders and accessors', () => {
  // §spec-36: reviewAction wraps the X12 306 reviewActionCode extension;
  // certified decisions may also carry an authorization number.
  const review = fhir.reviewActionExtension('approved');
  assert.equal(review.url, fhir.EXTENSION_REVIEW_ACTION);
  assert.deepEqual(review.extension, [
    {
      url: fhir.EXTENSION_REVIEW_ACTION_CODE,
      valueCodeableConcept: {
        coding: [
          {
            system: 'https://codesystem.x12.org/005010/306',
            code: 'A1',
            display: 'Certified in total',
          },
        ],
      },
    },
  ]);
  // Non-certified decisions never carry a number, with or without one given.
  assert.deepEqual(
    fhir.reviewActionExtension('denied', { number: 'AUTH-1' }),
    fhir.reviewActionExtension('denied'),
  );
  // Certified decisions do: the number sub-extension comes first.
  const certified = fhir.reviewActionExtension('modify', { number: 'AUTH-9' });
  assert.deepEqual(certified.extension[0], { url: 'number', valueString: 'AUTH-9' });
  assert.throws(() => fhir.reviewActionExtension('nonsense'), /Unknown review decision/);

  // §spec-37: the itemAuthorizedDetail builder only emits present fields.
  assert.deepEqual(fhir.itemAuthorizedDetailExtension(), {
    url: fhir.EXTENSION_ITEM_AUTHORIZED_DETAIL,
    extension: [],
  });
  const authorizedDetail = fhir.itemAuthorizedDetailExtension({
    productOrService: { coding: [{ code: '93458' }] },
    quantity: 2,
    unitPrice: { value: 120.5, currency: 'USD' },
  });
  assert.deepEqual(authorizedDetail.extension, [
    { url: 'productOrServiceCode', valueCodeableConcept: { coding: [{ code: '93458' }] } },
    { url: 'quantity', valueQuantity: { value: 2, unit: 'Units' } },
    { url: 'unitPrice', valueMoney: { value: 120.5, currency: 'USD' } },
  ]);
  // A null quantity is treated like an absent one.
  assert.deepEqual(fhir.itemAuthorizedDetailExtension({ quantity: null }).extension, []);

  assert.deepEqual(fhir.infoChangedExtension(), {
    url: fhir.EXTENSION_INFO_CHANGED,
    valueCode: 'changed',
  });
  assert.deepEqual(fhir.infoCancelledExtension(), {
    url: fhir.EXTENSION_INFO_CANCELLED,
    valueBoolean: true,
  });
  // §spec-69: the cancel marker URL is the modifierextension form ...
  assert.equal(
    fhir.EXTENSION_INFO_CANCELLED,
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/modifierextension-infoCancelled',
  );
  // ...and certificationType is a CodeableConcept coded from X12 1322.
  assert.deepEqual(fhir.certificationTypeExtension(3), {
    url: fhir.EXTENSION_CERTIFICATION_TYPE,
    valueCodeableConcept: {
      coding: [{ system: 'https://codesystem.x12.org/005010/1322', code: '3' }],
    },
  });
  assert.deepEqual(fhir.certificationTypeCodes({ extension: [fhir.certificationTypeExtension('I')] }), [
    'I',
  ]);
  assert.deepEqual(fhir.certificationTypeCodes({}), []);
  assert.deepEqual(
    fhir.certificationTypeCodes({
      extension: [{ url: fhir.EXTENSION_CERTIFICATION_TYPE, valueCodeableConcept: {} }],
    }),
    [],
  );

  assert.equal(fhir.hasExtension({ extension: [review] }, fhir.EXTENSION_REVIEW_ACTION), true);
  assert.equal(fhir.hasExtension({}, fhir.EXTENSION_REVIEW_ACTION), false);
  assert.equal(fhir.hasExtension({ extension: 'nope' }, fhir.EXTENSION_REVIEW_ACTION), false);
  // §spec-69: the cancel marker is looked up on modifierExtension.
  assert.equal(fhir.hasModifierExtension({ modifierExtension: [fhir.infoCancelledExtension()] }, fhir.EXTENSION_INFO_CANCELLED), true);
  assert.equal(fhir.hasModifierExtension({ extension: [fhir.infoCancelledExtension()] }, fhir.EXTENSION_INFO_CANCELLED), false);
  assert.equal(fhir.hasModifierExtension({}, fhir.EXTENSION_INFO_CANCELLED), false);
  assert.equal(fhir.getExtension({ extension: [review] }, fhir.EXTENSION_REVIEW_ACTION), review);
  assert.equal(fhir.getExtension({}, fhir.EXTENSION_REVIEW_ACTION), undefined);

  assert.equal(fhir.reviewActionCode({ extension: [review] }), 'A1');
  assert.equal(
    fhir.reviewActionCode({ extension: [{ url: fhir.EXTENSION_REVIEW_ACTION }] }),
    undefined,
  );
  assert.equal(
    fhir.reviewActionCode({
      extension: [{ url: fhir.EXTENSION_REVIEW_ACTION, extension: [{ url: 'other' }] }],
    }),
    undefined,
  );
  assert.equal(fhir.reviewActionCode({}), undefined);
});

test('fhir.js: resolveReference handles urn:uuid, Type/id, and junk', () => {
  const entries = [
    { fullUrl: 'urn:uuid:11111111-1111-4111-8111-111111111111', resource: { resourceType: 'Patient', id: 'p1' } },
    { fullUrl: 'urn:uuid:ABCDEF00-0000-4000-8000-000000000000', resource: { resourceType: 'Claim', id: 'c1' } },
    { fullUrl: 'http://no-urn', resource: { resourceType: 'Claim', id: 'c2' } },
  ];
  assert.deepEqual(
    fhir.resolveReference(entries, 'urn:uuid:11111111-1111-4111-8111-111111111111'),
    entries[0].resource,
  );
  // fullUrl comparison is case-insensitive (URN hex may be upper case).
  assert.deepEqual(
    fhir.resolveReference(entries, 'urn:uuid:abcdef00-0000-4000-8000-000000000000'),
    entries[1].resource,
  );
  assert.equal(fhir.resolveReference(entries, 'urn:uuid:22222222-2222-4222-8222-222222222222'), undefined);
  assert.deepEqual(fhir.resolveReference(entries, 'Claim/c1'), entries[1].resource);
  assert.equal(fhir.resolveReference(entries, 'Claim/nope'), undefined);
  assert.equal(fhir.resolveReference(entries, undefined), undefined);
  assert.equal(fhir.resolveReference(entries, 42), undefined);
  assert.equal(fhir.resolveReference(entries, 'not a reference'), undefined);
});

// --- routes/fhir/pas.service.js -----------------------------------------------------------

test('pas.js: applyItemDecision, bumpVersion, bundles, suppressedOutcome', () => {
  const response = { id: 'resp-12345678', item: [{ itemSequence: 1 }, { itemSequence: 2 }] };
  assert.equal(pas.applyItemDecision(response, 1, 'approved'), true);
  // §spec-36: the adjudication carries X12 306 A1 plus, for certified
  // decisions, the stable authorization number.
  const approvedAction = response.item[0].adjudication[0].extension[0].extension;
  assert.deepEqual(approvedAction[0], { url: 'number', valueString: 'AUTH-resp-123-1' });
  assert.equal(approvedAction[1].url, fhir.EXTENSION_REVIEW_ACTION_CODE);
  assert.equal(approvedAction[1].valueCodeableConcept.coding[0].code, 'A1');
  // Unknown sequences and empty responses are no-ops.
  assert.equal(pas.applyItemDecision(response, 99, 'approved'), false);
  assert.equal(pas.applyItemDecision({}, 1, 'approved'), false);

  // Extras: reason lands on the adjudication; null reasons are ignored.
  const withExtras = { id: 'resp-x', item: [{ itemSequence: 1 }] };
  assert.equal(
    pas.applyItemDecision(withExtras, 1, 'approved', { reason: { text: 'ok' } }),
    true,
  );
  assert.deepEqual(withExtras.item[0].adjudication[0].reason, { text: 'ok' });
  const kept = { id: 'resp-k', item: [{ itemSequence: 1 }] };
  assert.equal(pas.applyItemDecision(kept, 1, 'denied', { reason: null }), true);
  assert.equal(kept.item[0].adjudication[0].reason, undefined);
  // Non-certified decisions (A3) never carry a number.
  assert.equal(
    kept.item[0].adjudication[0].extension[0].extension.some((child) => child.url === 'number'),
    false,
  );
  // Non-modify decisions never create an addItem list.
  assert.equal(withExtras.addItem, undefined);

  // §spec-36/37: modify keeps the requested item as A6 and returns the
  // authorized detail as an addItem linked by itemSequence, adjudicated A1
  // under the SAME authorization number. Re-deciding replaces the addItem.
  const modifyResponse = { id: 'resp-mod', item: [{ itemSequence: 1 }, { itemSequence: 2 }] };
  assert.equal(
    pas.applyItemDecision(
      modifyResponse,
      1,
      'modify',
      { productOrService: { coding: [{ code: '93458' }] }, quantity: 2 },
    ),
    true,
  );
  const modified = modifyResponse.item[0].adjudication[0];
  assert.equal(modified.extension[0].extension[1].valueCodeableConcept.coding[0].code, 'A6');
  assert.equal(modifyResponse.addItem.length, 1);
  const addItem = modifyResponse.addItem[0];
  assert.deepEqual(addItem.itemSequence, [1]);
  assert.deepEqual(addItem.productOrService, { coding: [{ code: '93458' }] });
  assert.deepEqual(addItem.quantity, { value: 2, unit: 'Units' });
  assert.equal(addItem.adjudication[0].extension[0].extension[0].valueString, 'AUTH-resp-mod-1');
  assert.equal(addItem.extension[0].url, fhir.EXTENSION_ITEM_AUTHORIZED_DETAIL);
  assert.deepEqual(addItem.extension[0].extension, [
    { url: 'productOrServiceCode', valueCodeableConcept: { coding: [{ code: '93458' }] } },
    { url: 'quantity', valueQuantity: { value: 2, unit: 'Units' } },
  ]);
  // Re-deciding the same item replaces its addItem (latest decision wins).
  assert.equal(pas.applyItemDecision(modifyResponse, 1, 'modify', { quantity: 5 }), true);
  assert.equal(modifyResponse.addItem.length, 1);
  assert.equal(modifyResponse.addItem[0].quantity.value, 5);
  // A non-modify decision strips the addItem for that sequence (emptied list
  // becomes absence, not a persisted empty array).
  assert.equal(pas.applyItemDecision(modifyResponse, 1, 'approved'), true);
  assert.equal(modifyResponse.addItem, undefined);

  const withoutMeta = {};
  pas.bumpVersion(withoutMeta);
  assert.equal(withoutMeta.meta.versionId, '2');
  const withMeta = { meta: { versionId: '5' } };
  pas.bumpVersion(withMeta);
  assert.equal(withMeta.meta.versionId, '6');

  const claimRecord = {
    id: 'claim-1',
    resource: {
      type: {},
      identifier: [{ system: 'http://example.org/trn', value: 'TRN-1' }],
      patient: { reference: 'Patient/p1' },
      item: [{ sequence: 1 }],
    },
    state: { payerOrgId: 'org-x' },
  };
  const built = pas.buildPendedClaimResponse(claimRecord);
  assert.equal(built.insurer.reference, 'Organization/org-x');
  // R4 shape: itemSequence + adjudication only (no detail, no productOrService).
  assert.deepEqual(built.item[0], {
    itemSequence: 1,
    adjudication: [
      {
        category: {
          coding: [{ system: pas.ADJUDICATION_SYSTEM, code: 'submitted' }],
          text: 'Submitted',
        },
        extension: [
          {
            url: fhir.EXTENSION_REVIEW_ACTION,
            extension: [
              {
                url: fhir.EXTENSION_REVIEW_ACTION_CODE,
                valueCodeableConcept: {
                  coding: [
                    {
                      system: 'https://codesystem.x12.org/005010/306',
                      code: 'A4',
                      display: 'Pending',
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  });
  // The request TRN is echoed as the ClaimResponse identifier (§spec-30).
  assert.deepEqual(built.identifier, [{ system: 'http://example.org/trn', value: 'TRN-1' }]);
  // A claim without identifiers gets no empty identifier list.
  const noTrn = pas.buildPendedClaimResponse({
    id: 'c-y',
    resource: { type: {} },
    state: { payerOrgId: 'org-z' },
  });
  assert.equal(noTrn.identifier, undefined);
  const withInsurer = pas.buildPendedClaimResponse({
    ...claimRecord,
    resource: { ...claimRecord.resource, insurer: { reference: 'Organization/org-y' } },
  });
  assert.deepEqual(withInsurer.insurer, { reference: 'Organization/org-y' });
  // A claim without items still produces a valid (empty-item) response.
  const bare = pas.buildPendedClaimResponse({
    id: 'c-x',
    resource: { type: {} },
    state: { payerOrgId: 'org-z' },
  });
  assert.deepEqual(bare.item, []);

  const searched = pas.searchBundle([{ resourceType: 'Claim', id: 'c1' }], 'http://base');
  assert.equal(searched.type, 'searchset');
  assert.equal(searched.entry[0].fullUrl, 'http://base/fhir/R4/Claim/c1');

  // Response bundle (§spec-30): ClaimResponse first under urn:uuid:<id>,
  // identifier + timestamp per profile-pas-response-bundle.
  const responseBundle = pas.pasResponseBundle({ resourceType: 'ClaimResponse', id: 'cr-1' });
  assert.equal(responseBundle.type, 'collection');
  assert.equal(responseBundle.entry.length, 1);
  assert.equal(responseBundle.entry[0].fullUrl, 'urn:uuid:cr-1');
  assert.match(responseBundle.identifier.value, /^urn:uuid:/);
  assert.equal(responseBundle.identifier.system, 'urn:ietf:rfc:3986');
  assert.ok(!Number.isNaN(Date.parse(responseBundle.timestamp)));
  assert.deepEqual(responseBundle.meta.profile, [pas.PROFILE_PAS_RESPONSE_BUNDLE]);
  // Echo entries keep their request fullUrls (§spec-33).
  const echoed = pas.pasResponseBundle(
    { resourceType: 'ClaimResponse', id: 'cr-1' },
    [{ fullUrl: 'urn:uuid:echo-1', resource: { resourceType: 'Patient', id: 'p1' } }],
  );
  assert.deepEqual(echoed.entry.map((entry) => entry.fullUrl), ['urn:uuid:cr-1', 'urn:uuid:echo-1']);

  // Inquiry bundle: timestamp + inquiry profile, no identifier (min 0),
  // entries passed through as built by the route.
  const inquiry = pas.inquiryResponseBundle([
    { fullUrl: 'urn:uuid:cr-1', resource: { resourceType: 'ClaimResponse' } },
  ]);
  assert.ok(!Number.isNaN(Date.parse(inquiry.timestamp)));
  assert.equal(inquiry.identifier, undefined);
  assert.deepEqual(inquiry.meta.profile, [pas.PROFILE_PAS_INQUIRY_RESPONSE_BUNDLE]);
  assert.equal(inquiry.entry.length, 1);

  assert.match(pas.suppressedOutcome(1).issue[0].diagnostics, /1 referenced claim\(s\) was/);
  assert.match(pas.suppressedOutcome(3).issue[0].diagnostics, /3 referenced claim\(s\) were/);
});

// --- lib/errors.js ---------------------------------------------------------

test('errors.js: HttpError fallbacks, issueTypeFor, operationOutcome details', () => {
  const empty = new errorsLib.HttpError(400, '');
  assert.equal(empty.message, 'HTTP 400');
  assert.equal(errorsLib.issueTypeFor(400, 'custom'), 'custom');
  assert.equal(errorsLib.issueTypeFor(404), 'notfound');
  assert.equal(errorsLib.issueTypeFor(999), 'exception');

  const outcome = errorsLib.operationOutcome([
    {},
    { severity: 'warning', code: 'suppressed', diagnostics: 'd', details: 'dt', expression: [] },
    { expression: ['Claim.use'] },
  ]);
  assert.equal(outcome.issue[0].severity, 'error');
  assert.equal(outcome.issue[0].code, 'processing');
  assert.equal(outcome.issue[0].diagnostics, undefined);
  assert.equal(outcome.issue[1].details, 'dt');
  assert.equal(outcome.issue[1].expression, undefined); // empty array -> omitted
  assert.deepEqual(outcome.issue[2].expression, ['Claim.use']);
});

// --- lib/config.js ---------------------------------------------------------

test('config.js: issuer/jwksUrl fall back to PORT when env is unset', () => {
  const saved = {
    IDP_ISSUER: process.env.IDP_ISSUER,
    IDP_JWKS_URL: process.env.IDP_JWKS_URL,
    PORT: process.env.PORT,
    PA_PUBLIC_BASE_URL: process.env.PA_PUBLIC_BASE_URL,
  };
  try {
    delete process.env.IDP_ISSUER;
    delete process.env.IDP_JWKS_URL;
    process.env.PORT = '4321';
    assert.equal(config.issuer(), 'http://localhost:4321/idp');
    assert.equal(config.jwksUrl(), 'http://localhost:4321/idp/.well-known/jwks.json');
    delete process.env.PORT;
    assert.equal(config.issuer(), 'http://localhost:3000/idp');
    assert.equal(config.audience(), 'prior-auth-api');
    assert.equal(config.isFhirPath('/fhir/R4/Claim'), true);
    assert.equal(config.isFhirPath('/idp/token'), false);
    assert.equal(config.isFhirPath(undefined), false);

    // publicBaseUrl: the configured origin wins (path/query stripped); a
    // misconfigured value falls back to the PORT-derived localhost origin —
    // never the request's Host header.
    process.env.PA_PUBLIC_BASE_URL = 'https://pas.example.org/base/path';
    assert.equal(config.publicBaseUrl(), 'https://pas.example.org');
    process.env.PA_PUBLIC_BASE_URL = 'not a url';
    assert.equal(config.publicBaseUrl(), 'http://localhost:3000');
    process.env.PORT = '4321';
    assert.equal(config.publicBaseUrl(), 'http://localhost:4321');
    delete process.env.PA_PUBLIC_BASE_URL;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

// --- routes/fhir/validate-bundle.service.js ------------------------------------------------

test('validate-bundle.js: structural rejections', () => {
  const cases = [
    [() => null, /JSON object/],
    [() => 'text', /JSON object/],
    [() => ({ resourceType: 'Claim' }), /must be a Bundle/],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry = [null];
        return bundle;
      },
      /must be an object/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource = null;
        return bundle;
      },
      /must be a FHIR resource/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
        claimEntry.resource.id = 'bad id!';
        return bundle;
      },
      /valid FHIR id/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        delete bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.created;
        return bundle;
      },
      /Claim\.created is required/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.created = 'nope';
        return bundle;
      },
      /valid FHIR dateTime/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.type = {};
        return bundle;
      },
      /CodeableConcept/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.type.coding = [{}];
        return bundle;
      },
      /coding code is required/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.patient = {};
        return bundle;
      },
      /Reference with a reference string/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.insurance = [];
        return bundle;
      },
      /at least one coverage/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.insurance[0].sequence = 0;
        return bundle;
      },
      /insurance\[\]\.sequence/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.item[0].sequence = 0;
        return bundle;
      },
      /item\[\]\.sequence/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.item[0].servicedDate = 'nope';
        return bundle;
      },
      /servicedDate must be a valid FHIR date/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        const item = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.item[0];
        delete item.servicedDate;
        item.servicedPeriod = { end: '2027-02-16' };
        return bundle;
      },
      /Period with a start date/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.supportingInfo = [
          { sequence: 0 },
        ];
        return bundle;
      },
      /supportingInfo\[\]\.sequence/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.supportingInfo = [
          { sequence: 1 },
          { sequence: 1 },
        ];
        return bundle;
      },
      /Duplicate Claim\.supportingInfo sequence/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry = bundle.entry.filter((entry) => entry.resource.resourceType !== 'Claim');
        return bundle;
      },
      /first Bundle entry must be the Claim/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.find((entry) => entry.resource.resourceType === 'Claim').resource.patient = {
          reference: 'urn:uuid:99999999-9999-4999-8999-999999999999',
        };
        return bundle;
      },
      /could not be resolved/,
    ],
    // §spec-72: infoChanged valueCode is validated.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].extension.push({
          url: fhir.EXTENSION_INFO_CHANGED,
          valueCode: 'replaced',
        });
        return bundle;
      },
      /infoChanged valueCode must be "changed" or "added"/,
    ],
    // §spec-69: infoCancelled is valueBoolean true, on modifierExtension only.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].modifierExtension = [
          { url: fhir.EXTENSION_INFO_CANCELLED, valueBoolean: false },
        ];
        return bundle;
      },
      /valueBoolean true/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].extension.push(fhir.infoCancelledExtension());
        return bundle;
      },
      /place it in modifierExtension/,
    ],
    // §spec-25: unknown modifierExtension URLs are rejected; unknown plain
    // extensions are ignored (pinned in the positive test below).
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].modifierExtension = [
          { url: 'http://example.org/fhir/StructureDefinition/extension-unknown', valueString: 'x' },
        ];
        return bundle;
      },
      /Unsupported modifierExtension/,
    ],
    // Extension container shapes.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.extension = {};
        return bundle;
      },
      /extension must be an array/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].extension.push({ valueString: 'no url' });
        return bundle;
      },
      /entries must have a url/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].modifierExtension = 'nope';
        return bundle;
      },
      /modifierExtension must be an array/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].modifierExtension = [{ valueBoolean: true }];
        return bundle;
      },
      /modifierExtension entries must have a url/,
    ],
    // §spec-23: itemTraceNumber is an Identifier with system+value.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].extension.push({
          url: fhir.EXTENSION_ITEM_TRACE_NUMBER,
          valueIdentifier: { system: 'urn:trnorg:9012345678' },
        });
        return bundle;
      },
      /itemTraceNumber must be an Identifier/,
    ],
    // §spec-23 profile-claim: the TRN identifier is 1-2 Identifiers with
    // system+value.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.identifier.push(
          { system: 'urn:trnorg:9012345678', value: 'TRN-2' },
          { system: 'urn:trnorg:9012345678', value: 'TRN-3' },
        );
        return bundle;
      },
      /1-2 identifiers/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.identifier[0] = 'TRN-1';
        return bundle;
      },
      /must be an Identifier/,
    ],
    // Exactly one focal coverage, declared as a boolean.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.insurance[0].focal = 'yes';
        return bundle;
      },
      /focal must be declared/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.insurance[0].focal = false;
        return bundle;
      },
      /Exactly one Claim\.insurance entry must be focal/,
    ],
    // Item location: exactly one of locationCodeableConcept / locationReference.
    [
      () => {
        const bundle = buildSubmitBundle();
        delete bundle.entry[0].resource.item[0].locationCodeableConcept;
        return bundle;
      },
      /exactly one of locationCodeableConcept or locationReference/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.item[0].locationReference = { reference: 'Location/somewhere' };
        return bundle;
      },
      /exactly one of locationCodeableConcept or locationReference/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        const item = bundle.entry[0].resource.item[0];
        delete item.locationCodeableConcept;
        item.locationReference = {};
        return bundle;
      },
      /Reference with a reference string/,
    ],
    // Profile-required item extensions.
    [
      () => {
        const bundle = buildSubmitBundle();
        const item = bundle.entry[0].resource.item[0];
        item.extension = item.extension.filter(
          (ext) => ext.url !== fhir.EXTENSION_SERVICE_ITEM_REQUEST_TYPE,
        );
        return bundle;
      },
      /serviceItemRequestType extension/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        const item = bundle.entry[0].resource.item[0];
        item.extension = item.extension.filter((ext) => ext.url !== fhir.EXTENSION_CERTIFICATION_TYPE);
        return bundle;
      },
      /certificationType extension/,
    ],
    // §spec-65: a Claim/{id} related reference must be included in the bundle.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.related = [{ claim: { reference: 'Claim/not-in-bundle' } }];
        return bundle;
      },
      /must reference a Claim included in the bundle/,
    ],
    // §spec-14: the same Type/id under two fullUrls is the same resource twice.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.push({
          fullUrl: 'urn:uuid:bbbbbbbb-0000-4000-8000-0000000000bb',
          resource: { resourceType: 'Patient', id: 'member-alice' },
        });
        return bundle;
      },
      /appears more than once/,
    ],
    // Update-bundle Claim shape: at most two Claims, an update target is
    // required, and the echoed Claim must BE the target.
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.push(
          { fullUrl: UUIDS.target, resource: { resourceType: 'Claim', id: 'extra-1' } },
          { fullUrl: UUIDS.target2, resource: { resourceType: 'Claim', id: 'extra-2' } },
        );
        return bundle;
      },
      /at most two Claims/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry.push({
          fullUrl: UUIDS.target,
          resource: { resourceType: 'Claim', id: 'echo' },
        });
        return bundle;
      },
      /Two Claims require an update target/,
    ],
    [
      () => {
        const bundle = buildSubmitBundle();
        bundle.entry[0].resource.id = 'claim-target';
        bundle.entry.push({
          fullUrl: UUIDS.target,
          resource: { resourceType: 'Claim', id: 'someone-else' },
        });
        return bundle;
      },
      /must be the claim being updated/,
    ],
    // §spec-20: clinical entries must be declared via supportingInfo — even
    // when they are reachable through another attachment's reference.
    [
      () => {
        const bundle = buildSubmitBundle();
        const conditionUrn = 'urn:uuid:cccccccc-0000-4000-8000-0000000000c1';
        const documentUrn = 'urn:uuid:dddddddd-0000-4000-8000-0000000000d1';
        bundle.entry[0].resource.supportingInfo = [
          {
            sequence: 1,
            category: SUPPORTING_INFO_CATEGORY,
            valueReference: { reference: documentUrn },
          },
        ];
        bundle.entry.push(
          {
            fullUrl: conditionUrn,
            resource: { resourceType: 'Condition', subject: { reference: UUIDS.patient } },
          },
          {
            fullUrl: documentUrn,
            resource: {
              resourceType: 'DocumentReference',
              status: 'current',
              context: [{ reference: conditionUrn }],
            },
          },
        );
        return bundle;
      },
      /must be declared in Claim\.supportingInfo/,
    ],
  ];
  for (const [build, expected] of cases) {
    assert.throws(() => validateSubmitBundle(build()), expected, expected.toString());
  }
});

test('validate-bundle.js: valid optional extensions are accepted', () => {
  const bundle = buildSubmitBundle();
  const item = bundle.entry[0].resource.item[0];
  // A well-formed itemTraceNumber passes the shape check...
  item.extension.push({
    url: fhir.EXTENSION_ITEM_TRACE_NUMBER,
    valueIdentifier: { system: 'urn:trnorg:9012345678', value: 'TRN-XYZ' },
  });
  // ...unknown PLAIN extensions are ignored (§spec-25)...
  item.extension.push({
    url: 'http://example.org/fhir/StructureDefinition/extension-custom',
    valueString: 'ignored',
  });
  // ...and a valid infoCancelled modifier extension passes.
  item.modifierExtension = [fhir.infoCancelledExtension()];
  const result = validateSubmitBundle(bundle);
  assert.equal(result.isUpdate, false);
  assert.equal(result.claim.resourceType, 'Claim');
});

test('validate-bundle.js: references resolve by fullUrl as well as Type/id', () => {
  const bundle = buildSubmitBundle();
  const claimEntry = bundle.entry.find((entry) => entry.resource.resourceType === 'Claim');
  claimEntry.resource.patient = { reference: 'urn:uuid:11111111-1111-4111-8111-111111111111' };
  const result = validateSubmitBundle(bundle);
  assert.equal(result.claim.resourceType, 'Claim');
});

// --- plugins/crypto.js -----------------------------------------------------

test('crypto.js: decryptString reports a missing key', () => {
  const saved = process.env.PA_ENC_KEY;
  delete process.env.PA_ENC_KEY;
  try {
    assert.throws(
      () => cryptoLib.decryptString('v1.YWJj.ZGVm.gz'),
      /Cannot decrypt record/,
    );
  } finally {
    process.env.PA_ENC_KEY = saved;
  }
});

// --- plugins/identity.js ---------------------------------------------------

test('identity.js: isActiveOn date windows and statuses', () => {
  assert.equal(identity.isActiveOn(null, '2027-01-01'), false);
  assert.equal(identity.isActiveOn({ status: 'terminated' }, '2027-01-01'), false);
  assert.equal(identity.isActiveOn({ status: 'active', activeFrom: '2027-06-01' }, '2027-01-01'), false);
  assert.equal(identity.isActiveOn({ status: 'active', activeTo: '2026-12-31' }, '2027-01-01'), false);
  assert.equal(identity.isActiveOn({ status: 'active', activeFrom: '2026-01-01', activeTo: '2026-12-31' }, '2026-12-31'), true);
  assert.equal(identity.isActiveOn({ status: 'active' }, '2027-01-01'), true);
  assert.equal(identity.todayISO(), new Date().toISOString().slice(0, 10));
});

test('identity.js: pay-span resolution overlaps, ties, and gaps', async () => {
  const store = (await import('../plugins/store.js')).default;
  const put = (id, planId, activeFrom, extra = {}) =>
    store.put('paySpans', id, {
      id,
      memberId: 'member-scratch',
      planId,
      activeFrom,
      activeTo: '2030-12-31',
      status: 'active',
      ...extra,
    });
  // Latest start wins (comparator: a.activeFrom < b.activeFrom).
  await put('span-scratch-1a', 'plan-s1', '2027-01-01');
  await put('span-scratch-1b', 'plan-s1', '2027-06-01');
  const latest = await identity.resolvePaySpan('member-scratch', 'plan-s1', '2027-07-01');
  assert.equal(latest.id, 'span-scratch-1b');
  // Equal starts (comparator returns 0) — either span is acceptable.
  await put('span-scratch-2a', 'plan-s2', '2027-06-01');
  await put('span-scratch-2b', 'plan-s2', '2027-06-01');
  const tie = await identity.resolvePaySpan('member-scratch', 'plan-s2', '2027-07-01');
  assert.ok(['span-scratch-2a', 'span-scratch-2b'].includes(tie.id));
  // Key order puts the later-starting span first (comparator: > branch).
  await put('span-scratch-x', 'plan-s3', '2027-09-01');
  await put('span-scratch-y', 'plan-s3', '2027-06-01');
  const reversed = await identity.resolvePaySpan('member-scratch', 'plan-s3', '2027-10-01');
  assert.equal(reversed.id, 'span-scratch-x');
  // No coverage -> null (both resolvers).
  assert.equal(await identity.resolvePaySpan('member-scratch', 'plan-none', '2027-01-01'), null);
  assert.equal(
    await identity.resolvePaySpanForProduct('member-scratch', 'plan-none', '2027-01-01', 'prod-x'),
    null,
  );
  // Product-restricted spans only cover their own product.
  await put('span-scratch-p1', 'plan-p', '2027-01-01', { productId: 'prod-cath' });
  assert.ok(await identity.resolvePaySpanForProduct('member-scratch', 'plan-p', '2027-02-01', 'prod-cath'));
  assert.equal(await identity.resolvePaySpanForProduct('member-scratch', 'plan-p', '2027-02-01', 'prod-other'), null);
  // Plan-level resolution ignores product-restricted spans entirely.
  assert.equal(await identity.resolvePaySpan('member-scratch', 'plan-p', '2027-02-01'), null);
});

test('identity.js: member and product lookups', async () => {
  const acct = await identity.getAccount('acct-foster');
  assert.equal(acct.username, 'dr.foster');
  assert.equal(acct.role, 'provider');
  assert.equal(await identity.getAccount('no-such-account'), undefined);
  assert.equal(await identity.findMemberByMemberId('', 'MB-MER-0001'), undefined);
  assert.equal(await identity.findMemberByMemberId(12345, 'MB-MER-0001'), undefined);
  assert.equal(await identity.findMemberByMemberId(MEMBER_ID_SYSTEM, ''), undefined);
  // A value alone is not an identifier: a wrong-system match must not resolve.
  assert.equal(
    await identity.findMemberByMemberId('http://hospital.example/mrn', 'MB-MER-0001'),
    undefined,
  );
  const alice = await identity.findMemberByMemberId(MEMBER_ID_SYSTEM, 'MB-MER-0001');
  assert.equal(alice.id, 'member-alice');
  assert.equal(identity.memberHasPayerSlice(alice, 'org-meridian'), true);
  assert.equal(identity.memberHasPayerSlice(alice, 'org-nowhere'), false);
  assert.equal(identity.memberHasPayerSlice(null, 'org-meridian'), false);
  assert.equal(await identity.findProductByServiceCode('plan-meridian-ppo', ''), undefined);
  assert.equal(await identity.findProductByServiceCode('plan-meridian-ppo', 'no-such-code'), undefined);
  const product = await identity.findProductByServiceCode('plan-meridian-ppo', '93458');
  assert.ok(product);
  assert.equal(identity.hasScope({ scopes: ['pa.inquire'] }, 'pa.inquire'), true);
  assert.equal(identity.hasScope(null, 'pa.inquire'), false);
});

// --- plugins/passwords.js --------------------------------------------------

test('passwords.js: malformed stored hashes are rejected defensively', async () => {
  // Odd-length hex does not round-trip -> rejected before scrypt.
  assert.equal(
    await passwords.verifyPassword(`scrypt$1024$8$1$abc$${'aa'.repeat(32)}`, 'pw'),
    false,
  );
  // N must be a power of two greater than 1; scrypt throws and we return false.
  assert.equal(
    await passwords.verifyPassword(`scrypt$3$8$1$${'aabb'.repeat(8)}$${'aa'.repeat(32)}`, 'pw'),
    false,
  );
  // Wrong parameter shapes.
  assert.equal(await passwords.verifyPassword('plaintext', 'pw'), false);
  assert.equal(await passwords.verifyPassword(`scrypt$1024$8$1$${'aabb'}$${'aa'.repeat(32)}`, ''), false);
});

// --- middleware/00-access-logger.js ----------------------------------------

test('access logger: logs method+URL outside test env, redacting passwords', () => {
  const savedEnv = process.env.NODE_ENV;
  const logs = [];
  const originalLog = console.log;
  process.env.NODE_ENV = 'production';
  console.log = (...args) => logs.push(args.join(' '));
  try {
    let called = false;
    accessLogger.middleware(
      { method: 'GET', originalUrl: '/idp/token?password=secret&x=1' },
      {},
      () => {
        called = true;
      },
    );
    assert.ok(called);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /\[GET\] \/idp\/token\?password=\[redacted\]&x=1/);
  } finally {
    process.env.NODE_ENV = savedEnv;
    console.log = originalLog;
  }
});

// --- middleware/30-rate-limit.js -------------------------------------------

test('rate limit: prunes expired hits and falls back for missing ip / bad env', () => {
  const realNow = Date.now;
  try {
    // Missing req.ip -> 'unknown' bucket, request passes.
    let nextCalls = 0;
    rateLimit.middleware({ originalUrl: '/x', path: '/x' }, mockRes(), () => {
      nextCalls += 1;
    });
    assert.equal(nextCalls, 1);

    // Expired window: hits older than 60s are pruned away (bucket deleted).
    const fixed = 1_000_000_000_000;
    Date.now = () => fixed;
    rateLimit.middleware({ ip: 'rate-prune', originalUrl: '/x', path: '/x' }, mockRes(), () => {});
    Date.now = () => fixed + 61_000;
    nextCalls = 0;
    rateLimit.middleware({ ip: 'rate-prune', originalUrl: '/x', path: '/x' }, mockRes(), () => {
      nextCalls += 1;
    });
    assert.equal(nextCalls, 1); // pruned, not limited

    // Garbage env values fall back to the defaults (request passes).
    const savedToken = process.env.PA_RATE_TOKEN_PER_MIN;
    process.env.PA_RATE_TOKEN_PER_MIN = 'not-a-number';
    nextCalls = 0;
    rateLimit.middleware(
      { ip: 'rate-env', originalUrl: '/idp/token', path: '/idp/token' },
      mockRes(),
      () => {
        nextCalls += 1;
      },
    );
    assert.equal(nextCalls, 1);
    if (savedToken === undefined) {
      delete process.env.PA_RATE_TOKEN_PER_MIN;
    } else {
      process.env.PA_RATE_TOKEN_PER_MIN = savedToken;
    }
  } finally {
    Date.now = realNow;
  }
});

test('rate limit: pruneIdleBuckets clears stale hits', () => {
  const fixed = 2_000_000_000_000;
  const realNow = Date.now;
  try {
    Date.now = () => fixed;
    rateLimit.middleware({ ip: 'rate-prune-idle', originalUrl: '/x', path: '/x' }, mockRes(), () => {});
    rateLimit.middleware({ ip: 'rate-prune-idle', originalUrl: '/x', path: '/x' }, mockRes(), () => {});
    // Everything recorded at `fixed` is older than the window at fixed+61s.
    rateLimit.pruneIdleBuckets(fixed + 61_000);
    Date.now = () => fixed + 62_000;
    let nextCalls = 0;
    rateLimit.middleware({ ip: 'rate-prune-idle', originalUrl: '/x', path: '/x' }, mockRes(), () => {
      nextCalls += 1;
    });
    assert.equal(nextCalls, 1); // buckets were pruned, request passes
  } finally {
    Date.now = realNow;
  }
});

// --- middleware/80-not-found.js --------------------------------------------

test('not-found: passes through when the response already started', () => {
  let calls = 0;
  const headersSent = mockRes();
  headersSent.headersSent = true;
  notFound.middleware({ path: '/x' }, headersSent, () => {
    calls += 1;
  });
  const ended = mockRes();
  ended.writableEnded = true;
  notFound.middleware({ path: '/x' }, ended, () => {
    calls += 1;
  });
  assert.equal(calls, 2);
  assert.equal(headersSent.statusCode, null);
});

// --- error handlers ---------------------------------------------------------

test('main error handler: Request failed, passthrough, production logging, expressions', () => {
  // No diagnostics and no message -> generic client text.
  const bare = mockRes();
  mainErrors.middleware({ status: 400 }, { path: '/x' }, bare, () => {});
  assert.deepEqual(bare.body, { message: 'Request failed' });

  // headersSent / writableEnded -> forward to the next handler.
  let forwarded = null;
  const late = mockRes();
  late.headersSent = true;
  const error = new Error('late');
  mainErrors.middleware(error, { path: '/x' }, late, (caught) => {
    forwarded = caught;
  });
  assert.equal(forwarded, error);
  const ended = mockRes();
  ended.writableEnded = true;
  mainErrors.middleware(error, { path: '/x' }, ended, (caught) => {
    forwarded = caught;
  });
  assert.equal(forwarded, error);

  // 5xx outside test env logs the detail server-side only.
  const savedEnv = process.env.NODE_ENV;
  const logged = [];
  const originalError = console.error;
  process.env.NODE_ENV = 'production';
  console.error = (...args) => logged.push(args);
  try {
    const res = mockRes();
    mainErrors.middleware({ status: 500, message: 'secret internals' }, { path: '/x' }, res, () => {});
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { message: 'Internal Server Error' });
    assert.ok(logged.some((args) => args[0] === '[error]' && args[1] === 'secret internals'));
  } finally {
    process.env.NODE_ENV = savedEnv;
    console.error = originalError;
  }

  // FHIR path through the main handler: OperationOutcome with expression.
  const fhirRes = mockRes();
  mainErrors.middleware(
    { status: 400, diagnostics: 'Bad field', expression: ['Claim.use'] },
    { path: '/fhir/R4/Claim' },
    fhirRes,
    () => {},
  );
  assert.equal(fhirRes.statusCode, 400);
  assert.equal(fhirRes.body.resourceType, 'OperationOutcome');
  assert.deepEqual(fhirRes.body.issue[0].expression, ['Claim.use']);

  // §spec-39: the main handler's FHIR branch also answers 5XX empty.
  const fhir5xx = mockRes();
  mainErrors.middleware({ status: 503 }, { path: '/fhir/R4/Claim' }, fhir5xx, () => {});
  assert.equal(fhir5xx.statusCode, 503);
  assert.equal(fhir5xx.ended, true);
  assert.equal(fhir5xx.body, null);
});

test('fhir error handler: status fallback, message fallback, production logging', () => {
  // No usable status -> 500; §spec-39: 5XX gets an empty body, not an
  // OperationOutcome.
  const noStatus = mockRes();
  fhirErrors.middleware(new Error('weird'), { path: '/fhir/R4/Claim' }, noStatus, () => {});
  assert.equal(noStatus.statusCode, 500);
  assert.equal(noStatus.ended, true);
  assert.equal(noStatus.body, null);

  // Message fallback and final fallback.
  const withMessage = mockRes();
  fhirErrors.middleware({ status: 400, message: 'plain message' }, { path: '/fhir/R4/Claim' }, withMessage, () => {});
  assert.equal(withMessage.body.issue[0].diagnostics, 'plain message');

  const emptyDiagnostics = mockRes();
  fhirErrors.middleware(
    { status: 400, diagnostics: '', message: 'm' },
    { path: '/fhir/R4/Claim' },
    emptyDiagnostics,
    () => {},
  );
  assert.equal(emptyDiagnostics.body.issue[0].diagnostics, 'm');

  const bare = mockRes();
  fhirErrors.middleware({ status: 400 }, { path: '/fhir/R4/Claim' }, bare, () => {});
  assert.equal(bare.body.issue[0].diagnostics, 'Request failed');

  // 5xx outside test env logs server-side detail.
  const savedEnv = process.env.NODE_ENV;
  const logged = [];
  const originalError = console.error;
  process.env.NODE_ENV = 'production';
  console.error = (...args) => logged.push(args);
  try {
    const res = mockRes();
    fhirErrors.middleware({ status: 500, message: 'internal' }, { path: '/fhir/R4/Claim' }, res, () => {});
    assert.ok(logged.some((args) => args[0] === '[fhir error]' && args[1] === 'internal'));
  } finally {
    process.env.NODE_ENV = savedEnv;
    console.error = originalError;
  }
});

// --- plugins/audit.js (AuditLog class) --------------------------------------

test('audit: entry defaults, cross-instance load, verify, and read errors', async () => {
  const file = path.join(tmpRoot, 'audit-unit.jsonl');
  const log = new AuditLog(file);

  // record({}) fills every default.
  const entry = await log.record({});
  assert.deepEqual(entry.actor, { sub: 'anonymous' });
  assert.equal(entry.action, 'unknown');
  assert.equal(entry.resourceType, null);
  assert.equal(entry.resourceId, null);
  assert.equal(entry.outcome, 'success');
  await log.record({ action: 'second', actor: { sub: 'u', role: 'r' } });

  // A fresh instance loads the existing chain and continues it.
  const fresh = new AuditLog(file);
  await fresh.load();
  assert.equal(fresh.count, 2);
  const third = await fresh.record({ action: 'third' });
  assert.equal(third.seq, 3);
  const verification = await fresh.verify();
  assert.equal(verification.valid, true);
  assert.equal(verification.count, 3);

  // verify() on a missing file is valid-and-empty (no anchor to compare).
  const missing = new AuditLog(path.join(tmpRoot, 'no-such', 'audit.jsonl'));
  assert.deepEqual(await missing.verify(), {
    valid: true,
    count: 0,
    brokenAt: null,
    anchor: 'missing',
  });

  // Non-ENOENT read errors (a directory) propagate from both load and verify.
  const directory = new AuditLog(tmpRoot);
  await assert.rejects(() => directory.load());
  await assert.rejects(() => directory.verify());
});

// --- routes/fhir/notify.service.js (subscriptionOrgIdentifiers) ------------------------------

test('notify: org-identifier filter parsing', () => {
  const FILTER_URL =
    'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria';
  const withFilter = (valueString) => ({
    id: 'sub-1',
    resource: {
      resourceType: 'Subscription',
      _criteria: { extension: [{ url: FILTER_URL, valueString }] },
    },
  });
  // A single id and a comma-separated list both parse.
  assert.deepEqual(subscriptionOrgIdentifiers(withFilter('org-identifier=1902000001')), [
    '1902000001',
  ]);
  assert.deepEqual(subscriptionOrgIdentifiers(withFilter('org-identifier=a,b')), ['a', 'b']);
  // Whitespace around the expression and ids is tolerated.
  assert.deepEqual(subscriptionOrgIdentifiers(withFilter('  org-identifier= a , b ')), ['a', 'b']);
  // Anything else is null — a subscription without a parsable filter never
  // matches (no blanket-delivery fallback).
  assert.equal(subscriptionOrgIdentifiers(undefined), null);
  assert.equal(subscriptionOrgIdentifiers({ id: 's', resource: {} }), null);
  assert.equal(
    subscriptionOrgIdentifiers({
      id: 's',
      resource: { _criteria: { extension: [{ url: 'http://example.org/other', valueString: 'org-identifier=a' }] } },
    }),
    null,
  );
  assert.equal(subscriptionOrgIdentifiers(withFilter('ClaimResponse.patient=Patient/member-alice')), null);
  assert.equal(subscriptionOrgIdentifiers(withFilter('org-identifier=')), null);
  assert.equal(subscriptionOrgIdentifiers(withFilter('org-identifier=a,,b')), null);
  assert.equal(subscriptionOrgIdentifiers(withFilter('identifier=a')), null);
});