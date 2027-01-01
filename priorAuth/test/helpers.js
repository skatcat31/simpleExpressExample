// Shared test support. Each test file runs in its own process (node --test),
// so environment setup here is process-local and safe.

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SEED_DATES } from '../lib/seed-data.js';

export const DEMO_PASSWORD = 'demo-password';

// Boot the app with a fresh encrypted data dir and an ephemeral-port server.
// Environment must be set BEFORE importing app.js (plugins initialize at
// import time), which is why this is a function, not module top level.
export async function bootApp(options = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-test-'));
  process.env.DATA_DIR = path.join(tmpRoot, 'data');
  process.env.PA_ENC_KEY = options.encKey ?? randomBytes(32).toString('base64');
  process.env.NODE_ENV = 'test';
  process.env.SCRYPT_N = '4096'; // fast hashing for tests
  for (const [key, value] of Object.entries(options.env ?? {})) {
    process.env[key] = value;
  }

  const { app } = await import('../app.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  // Point issuer/JWKS/subscription-allowlist at the ephemeral port (config
  // and the SSRF guard read these lazily, at request time).
  process.env.PA_PUBLIC_BASE_URL = baseUrl;
  process.env.IDP_ISSUER = `${baseUrl}/idp`;
  process.env.IDP_JWKS_URL = `${baseUrl}/idp/.well-known/jwks.json`;

  const store = (await import('../plugins/store.js')).default;
  const audit = (await import('../plugins/audit.js')).default;

  return {
    app,
    server,
    baseUrl,
    store,
    audit,
    tmpRoot,
    async cleanup() {
      await new Promise((resolve) => server.close(resolve));
      await rm(tmpRoot, { recursive: true, force: true });
    },
  };
}

export async function request(baseUrl, target, { token, method = 'GET', body, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) {
    finalHeaders.authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    finalHeaders['content-type'] ??= 'application/fhir+json';
  }
  const response = await fetch(`${baseUrl}${target}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    // Non-JSON or empty body; tests assert on status/headers instead.
  }
  return { status: response.status, json, headers: response.headers };
}

const tokenCache = new Map();

export async function getToken(baseUrl, username, password = DEMO_PASSWORD) {
  const cacheKey = `${baseUrl}:${username}:${password}`;
  if (tokenCache.has(cacheKey)) {
    return tokenCache.get(cacheKey);
  }
  const response = await request(baseUrl, '/idp/token', {
    method: 'POST',
    body: { username, password },
  });
  if (response.status !== 200) {
    throw new Error(`Token request failed for ${username}: ${response.status}`);
  }
  tokenCache.set(cacheKey, response.json.access_token);
  return response.json.access_token;
}

// Tokens for every demo role, cached per base URL.
export async function demoTokens(baseUrl) {
  return {
    foster: await getToken(baseUrl, 'dr.foster'),
    alvarez: await getToken(baseUrl, 'dr.alvarez'),
    raman: await getToken(baseUrl, 'dr.raman'),
    meridian: await getToken(baseUrl, 'payer.meridian'),
    alice: await getToken(baseUrl, 'member.alice'),
    omar: await getToken(baseUrl, 'member.omar'),
    lena: await getToken(baseUrl, 'member.lena'),
  };
}

// --- FHIR bundle builders -------------------------------------------------

export const MEMBER_ID_SYSTEM = 'http://example.org/fhir/member-id';

// PAS extension URLs / X12 code systems used by the fixtures (mirrors
// routes/fhir/fhir.service.js; kept literal here so tests stay readable).
export const PAS_EXT = {
  SERVICE_ITEM_REQUEST_TYPE:
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-serviceItemRequestType',
  CERTIFICATION_TYPE:
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-certificationType',
  INFO_CHANGED:
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged',
  // §spec-69: the cancel marker is a MODIFIER extension.
  INFO_CANCELLED:
    'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/modifierextension-infoCancelled',
};
export const X12_CERT_SYSTEM = 'https://codesystem.x12.org/005010/1322';
export const X12_REQUEST_TYPE_SYSTEM = 'https://codesystem.x12.org/005010/1525';
export const TRN_SYSTEM = 'urn:trnorg:9012345678';

// A fresh certificationType extension (I = Initial, 3 = Cancel, ...).
export function certificationType(code) {
  return {
    url: PAS_EXT.CERTIFICATION_TYPE,
    valueCodeableConcept: { coding: [{ system: X12_CERT_SYSTEM, code: String(code) }] },
  };
}

// A profile-conforming Claim.item (PAS profile-claim: category, location,
// and the serviceItemRequestType/certificationType extensions are required).
export function makeItem({ sequence = 1, code = '93458', date = SEED_DATES.demoServiceDate, extensions = [] } = {}) {
  return {
    sequence,
    category: {
      coding: [{ system: 'https://codesystem.x12.org/005010/1365', code: '3', display: 'Consultation' }],
    },
    productOrService: {
      coding: [{ system: 'http://www.ama-assn.org/go/cpt', code }],
    },
    locationCodeableConcept: {
      coding: [
        {
          system: 'https://www.cms.gov/Medicare/Coding/place-of-service-codes/Place_of_Service_Code_Set',
          code: '11',
          display: 'Office',
        },
      ],
    },
    extension: [
      {
        url: PAS_EXT.SERVICE_ITEM_REQUEST_TYPE,
        valueCodeableConcept: {
          coding: [{ system: X12_REQUEST_TYPE_SYSTEM, code: 'SC', display: 'Specialty Care Review' }],
        },
      },
      certificationType('I'),
      ...extensions,
    ],
    servicedDate: date,
  };
}

export const UUIDS = {
  patient: 'urn:uuid:11111111-1111-4111-8111-111111111111',
  insurer: 'urn:uuid:22222222-2222-4222-8222-222222222222',
  practitioner: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  coverage: 'urn:uuid:44444444-4444-4444-8444-444444444444',
  claim: 'urn:uuid:55555555-5555-4555-8555-555555555555',
  // Extra urns for update bundles: the echoed (target) Claim entries the IG's
  // Claim.related form requires (§spec-65).
  target: 'urn:uuid:66666666-6666-4666-8666-666666666666',
  target2: 'urn:uuid:88888888-8888-4888-8888-888888888888',
};

// Claim.supportingInfo.category for attachment-style supporting resources
// (PAS PASTempCodes; the IG example uses "additionalInformation").
export const SUPPORTING_INFO_CATEGORY = {
  coding: [
    {
      system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes',
      code: 'additionalInformation',
    },
  ],
};

export const MEMBER_VALUES = {
  'member-alice': 'MB-MER-0001',
  'member-omar': 'MB-MER-0002',
  'member-lena': 'MB-CAS-0010',
};

export function buildSubmitBundle(options = {}) {
  const {
    memberId = 'member-alice',
    memberValue = MEMBER_VALUES[memberId],
    payer = 'org-meridian',
    practitioner = 'prov-foster',
    code = '93458',
    date = SEED_DATES.demoServiceDate,
    claimId,
    trn = `TRN-${randomBytes(4).toString('hex')}`,
    item,
    senderId,
  } = options;
  const claim = {
    resourceType: 'Claim',
    identifier: [{ system: TRN_SYSTEM, value: trn }],
    status: 'active',
    use: 'preauthorization',
    type: {
      coding: [{ system: 'http://terminology.hl7.org/CodeSystem/claim-type', code: 'professional' }],
    },
    priority: {
      coding: [{ system: 'http://terminology.hl7.org/CodeSystem/process-priority', code: 'normal' }],
    },
    patient: { reference: `Patient/${memberId}` },
    insurer: { reference: `Organization/${payer}` },
    provider: { reference: `Practitioner/${practitioner}` },
    created: new Date().toISOString(),
    billablePeriod: { start: date, end: date },
    insurance: [
      { sequence: 1, focal: true, coverage: { reference: `Coverage/coverage-${memberId}` } },
    ],
    item: [item ?? makeItem({ code, date })],
  };
  if (senderId !== undefined) {
    // §spec-58: TransmissionIdentifiers with the interchange sender id
    // (X12 ISA06). Tests submit as one office at a time; the server
    // validates the value against the submitting office's identifier.
    claim.extension = [
      {
        url: 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-TransmissionIdentifiers',
        extension: [{ url: 'interchangeSenderID', valueString: senderId }],
      },
    ];
  }
  if (claimId !== undefined) {
    claim.id = claimId;
  }
  // §spec-12: the Claim is the FIRST entry; supporting resources follow.
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      { fullUrl: UUIDS.claim, resource: claim },
      {
        fullUrl: UUIDS.patient,
        resource: {
          resourceType: 'Patient',
          id: memberId,
          identifier: [{ system: MEMBER_ID_SYSTEM, value: memberValue }],
        },
      },
      { fullUrl: UUIDS.insurer, resource: { resourceType: 'Organization', id: payer } },
      {
        fullUrl: UUIDS.practitioner,
        resource: {
          resourceType: 'Practitioner',
          id: practitioner,
        },
      },
      {
        fullUrl: UUIDS.coverage,
        resource: {
          resourceType: 'Coverage',
          id: `coverage-${memberId}`,
          status: 'active',
          beneficiary: { reference: `Patient/${memberId}` },
          payor: [{ reference: `Organization/${payer}` }],
          identifier: [{ system: MEMBER_ID_SYSTEM, value: memberValue }],
        },
      },
    ],
  };
}

export function buildInquiryBundle(claimIds) {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: claimIds.map((id, index) => ({
      fullUrl: `urn:uuid:${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      resource: { resourceType: 'Claim', id },
    })),
  };
}

// Extract the Claim / ClaimResponse from a $submit response bundle.
export function submitParts(bundle) {
  const entries = bundle?.entry ?? [];
  return {
    claim: entries.find((entry) => entry.resource?.resourceType === 'Claim')?.resource,
    response: entries.find((entry) => entry.resource?.resourceType === 'ClaimResponse')?.resource,
  };
}

// Decrypt the IdP signing key record so tests can forge tokens (expired,
// wrong claims, wrong algorithm, ...) with jose directly.
export async function getIdpSigningMaterial() {
  const { decryptString } = await import('../plugins/crypto.js');
  const { readFile } = await import('node:fs/promises');
  const store = (await import('../plugins/store.js')).default;
  const path = await import('node:path');
  const file = path.join(store.dataDir, 'keys', 'idp-signing.key');
  const raw = await readFile(file, 'utf8');
  return JSON.parse(decryptString(raw));
}

export async function forgeToken(claims, options = {}) {
  const { SignJWT, importJWK, generateKeyPair, exportJWK } = await import('jose');
  const material = await getIdpSigningMaterial();
  let privateKey;
  let kid = material.kid;
  let alg = 'ES256';
  if (options.algorithm === 'RS256') {
    const pair = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
    privateKey = await exportJWK(pair.privateKey);
    kid = options.kid ?? 'forged-rsa';
    alg = 'RS256';
  } else if (options.freshKey) {
    const pair = await generateKeyPair('ES256', { extractable: true });
    privateKey = await exportJWK(pair.privateKey);
    kid = options.kid ?? 'forged-ec';
  } else {
    privateKey = material.privateJwk;
  }
  const key = await importJWK(privateKey, alg);
  const builder = new SignJWT(claims)
    .setProtectedHeader({ alg, kid })
    .setIssuer(options.issuer ?? process.env.IDP_ISSUER)
    .setAudience(options.audience ?? 'prior-auth-api')
    .setIssuedAt()
    .setNotBefore(new Date());
  if (options.expired) {
    builder.setExpirationTime('-1h');
  } else if (options.noExpiry !== true) {
    builder.setExpirationTime('15m');
  }
  if (options.noJti !== true) {
    builder.setJti(randomBytes(8).toString('hex'));
  }
  return builder.sign(key);
}