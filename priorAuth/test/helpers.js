// Shared test support. Each test file runs in its own process (node --test),
// so environment setup here is process-local and safe.

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

export const UUIDS = {
  patient: 'urn:uuid:11111111-1111-4111-8111-111111111111',
  insurer: 'urn:uuid:22222222-2222-4222-8222-222222222222',
  practitioner: 'urn:uuid:33333333-3333-4333-8333-333333333333',
  coverage: 'urn:uuid:44444444-4444-4444-8444-444444444444',
  claim: 'urn:uuid:55555555-5555-4555-8555-555555555555',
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
    date = '2027-02-15',
    claimId,
  } = options;
  const claim = {
    resourceType: 'Claim',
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
      { sequence: 1, coverage: { reference: `Coverage/coverage-${memberId}` } },
    ],
    item: [
      {
        sequence: 1,
        productOrService: {
          coding: [{ system: 'http://www.ama-assn.org/go/cpt', code }],
        },
        servicedDate: date,
      },
    ],
  };
  if (claimId !== undefined) {
    claim.id = claimId;
  }
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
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
        resource: { resourceType: 'Practitioner', id: practitioner },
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
      { fullUrl: UUIDS.claim, resource: claim },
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