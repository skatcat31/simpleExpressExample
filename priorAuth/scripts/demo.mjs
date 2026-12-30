#!/usr/bin/env node
// scripts/demo.mjs — end-to-end walkthrough against a freshly spawned server.
//
// Boots the REAL server (index.js) with an ephemeral PA_ENC_KEY, a temp
// DATA_DIR, and a free port, waits for /healthz, then walks through the
// Phase-2 feature set with fetch, printing ✓/✗ per step:
//
//   token → $submit (attachment) → $review (units + reason, If-Match) →
//   stale-ETag 412 → $inquiry (attachments) → ClaimUpdate via Claim.related →
//   member search _count/page → Subscription + IG-format webhook receipt →
//   revoke → 401 → FAM (pend → Task → $submit-attachment → $inquiry) →
//   expired-span rejection (date-lapsed coverage)
//
// Exits nonzero if any step fails. The temp data dir is always removed.
//
// Usage: npm run demo

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SEED_DATES } from '../lib/seed-data.js';

const REPO = path.resolve(import.meta.dirname, '..');
const DEMO_PASSWORD = 'demo-password';
const MEMBER_ID_SYSTEM = 'http://example.org/fhir/member-id';
const INFO_CHANGED =
  'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-infoChanged';
const PAS_EXT = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition';

let passCount = 0;
let failCount = 0;

function step(name, ok, detail = '') {
  if (ok) {
    passCount += 1;
  } else {
    failCount += 1;
  }
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms`);
}

function buildSubmitBundle(options = {}) {
  const {
    date,
    code,
    claimId,
    withAttachment = false,
    updateViaRelated = false,
    updateCode,
    // Subject defaults: the standard demo flow (alice on Meridian, submitted
    // by Dr. Foster). The expired-span step overrides them for a Cascade
    // claim through Summit.
    patient = { id: 'member-alice', memberValue: 'MB-MER-0001' },
    insurer = 'org-meridian',
    provider = 'prov-foster',
    senderId = '1902000001', // Riverside's NPI (the demo subscription filter)
  } = options;
  const conditionUrn = `urn:uuid:${randomUUID()}`;
  const documentUrn = `urn:uuid:${randomUUID()}`;
  const claim = {
    resourceType: 'Claim',
    identifier: [{ system: 'urn:trnorg:9012345678', value: `TRN-${randomUUID().slice(0, 8)}` }],
    // §spec-58: the demo claim carries the submitting office's sending-system
    // identifier, so the org-identifier subscription created in step 9
    // matches it.
    extension: [
      {
        url: `${PAS_EXT}/extension-TransmissionIdentifiers`,
        extension: [{ url: 'interchangeSenderID', valueString: senderId }],
      },
    ],
    status: 'active',
    use: 'preauthorization',
    type: {
      coding: [
        { system: 'http://terminology.hl7.org/CodeSystem/claim-type', code: 'professional' },
      ],
    },
    priority: {
      coding: [{ system: 'http://terminology.hl7.org/CodeSystem/process-priority', code: 'normal' }],
    },
    patient: { reference: `Patient/${patient.id}` },
    insurer: { reference: `Organization/${insurer}` },
    provider: { reference: `Practitioner/${provider}` },
    created: new Date().toISOString(),
    billablePeriod: { start: date, end: date },
    insurance: [
      { sequence: 1, focal: true, coverage: { reference: `Coverage/coverage-${patient.id}` } },
    ],
    item: [
      {
        sequence: 1,
        category: {
          coding: [
            { system: 'https://codesystem.x12.org/005010/1365', code: '3', display: 'Consultation' },
          ],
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
            url: `${PAS_EXT}/extension-serviceItemRequestType`,
            valueCodeableConcept: {
              coding: [
                {
                  system: 'https://codesystem.x12.org/005010/1525',
                  code: 'SC',
                  display: 'Specialty Care Review',
                },
              ],
            },
          },
          {
            url: `${PAS_EXT}/extension-certificationType`,
            valueCodeableConcept: {
              coding: [
                { system: 'https://codesystem.x12.org/005010/1322', code: 'I', display: 'Initial' },
              ],
            },
          },
        ],
        servicedDate: date,
      },
    ],
  };
  const entries = [
    {
      fullUrl: `urn:uuid:${randomUUID()}`,
      resource: {
        resourceType: 'Patient',
        id: patient.id,
        identifier: [{ system: MEMBER_ID_SYSTEM, value: patient.memberValue }],
      },
    },
    { fullUrl: `urn:uuid:${randomUUID()}`, resource: { resourceType: 'Organization', id: insurer } },
    { fullUrl: `urn:uuid:${randomUUID()}`, resource: { resourceType: 'Practitioner', id: provider } },
    {
      fullUrl: `urn:uuid:${randomUUID()}`,
      resource: {
        resourceType: 'Coverage',
        id: `coverage-${patient.id}`,
        status: 'active',
        beneficiary: { reference: `Patient/${patient.id}` },
        payor: [{ reference: `Organization/${insurer}` }],
        identifier: [{ system: MEMBER_ID_SYSTEM, value: patient.memberValue }],
      },
    },
  ];

  if (claimId !== undefined && !updateViaRelated) {
    // The Claim.id update form. The related form (below) names the target
    // through Claim.related instead and carries no id on the payload.
    claim.id = claimId;
  }
  if (updateViaRelated) {
    // ClaimUpdate through Claim.related (the IG pattern): the payload Claim
    // carries no id; the target is named through the related reference and
    // echoed as a second Claim entry (§spec-65).
    claim.related = [{ claim: { reference: `Claim/${claimId}` } }];
    claim.item[0].extension.push({ url: INFO_CHANGED, valueCode: 'changed' });
    claim.item[0].productOrService.coding[0].code = updateCode;
    entries.push({
      fullUrl: `urn:uuid:${randomUUID()}`,
      resource: { resourceType: 'Claim', id: claimId },
    });
  }
  if (withAttachment) {
    claim.supportingInfo = [
      {
        sequence: 1,
        category: {
          coding: [
            {
              system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes',
              code: 'additionalInformation',
            },
          ],
        },
        valueReference: { reference: conditionUrn },
      },
      {
        sequence: 2,
        category: {
          coding: [
            {
              system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes',
              code: 'additionalInformation',
            },
          ],
        },
        valueReference: { reference: documentUrn },
      },
    ];
    entries.push(
      {
        fullUrl: conditionUrn,
        resource: {
          resourceType: 'Condition',
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'I25.10' }] },
          subject: { reference: `Patient/${patient.id}` },
        },
      },
      {
        fullUrl: documentUrn,
        resource: {
          resourceType: 'DocumentReference',
          status: 'current',
          subject: { reference: `Patient/${patient.id}` },
          context: [{ reference: conditionUrn }],
        },
      },
    );
  }
  // §spec-12: the Claim is the FIRST entry.
  entries.unshift({ fullUrl: `urn:uuid:${randomUUID()}`, resource: claim });
  return { resourceType: 'Bundle', type: 'collection', entry: entries };
}

async function main() {
  const encKey = randomBytes(32).toString('base64');
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'priorauth-demo-'));
  const dataDir = path.join(tmpRoot, 'data');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // The demo process owns the key: it can decrypt the audit log to prove
  // webhook delivery (same trust model as an operator inspecting their data).
  process.env.PA_ENC_KEY = encKey;
  const auditFile = path.join(dataDir, 'audit', 'audit.log.jsonl');

  const server = spawn(process.execPath, [path.join(REPO, 'index.js')], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PA_ENC_KEY: encKey,
      DATA_DIR: dataDir,
      PORT: String(port),
      PA_PUBLIC_BASE_URL: baseUrl,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let serverLog = '';
  server.stderr.on('data', (chunk) => {
    serverLog += chunk;
  });

  async function call(method, target, { token, body, headers } = {}) {
    const res = await fetch(`${baseUrl}${target}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // Non-JSON body; steps assert on status/headers.
    }
    return { status: res.status, json, headers: res.headers };
  }

  async function getToken(username) {
    const res = await call('POST', '/idp/token', {
      body: { username, password: DEMO_PASSWORD },
    });
    if (res.status !== 200) {
      throw new Error(`token request failed for ${username}: ${res.status}`);
    }
    return res.json.access_token;
  }

  async function submit(token, bundle) {
    return call('POST', '/fhir/R4/Claim/$submit', { token, body: bundle });
  }

  async function waitForAuditEntry(predicate, timeoutMs = 5000) {
    const { decryptString } = await import('../plugins/crypto.js');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const raw = await readFile(auditFile, 'utf8');
        const entries = raw
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(decryptString(line)));
        const found = entries.find(predicate);
        if (found) {
          return found;
        }
      } catch {
        // Audit file not written yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  try {
    console.log(`priorAuth demo — spawning server on ${baseUrl}`);
    await waitForHealth(baseUrl, 20_000);
    console.log('server healthy; running the walkthrough\n');

    // 1. Tokens for every role used below.
    const foster = await getToken('dr.foster');
    const meridian = await getToken('payer.meridian');
    const alice = await getToken('member.alice');
    step('1. tokens issued (provider, payer reviewer, member)', Boolean(foster && meridian && alice));

    // 2. $submit with supporting attachments.
    const submitted = await submit(
      foster,
      buildSubmitBundle({ date: SEED_DATES.demoServiceDate, code: '93458', withAttachment: true }),
    );
    const claimEntry = submitted.json?.entry?.find(
      (entry) => entry.resource?.resourceType === 'Claim',
    )?.resource;
    const claimId = claimEntry?.id;
    step('2. $submit (Claim + attachments)', submitted.status === 201 && Boolean(claimId), `claim ${claimId ?? 'missing'}`);

    // A second claim so the member search has something to paginate — and
    // so the FAM flow (step 11) has a claim left to pend.
    const second = await submit(foster, buildSubmitBundle({ date: SEED_DATES.demoServiceDatePlus1, code: '70551' }));
    const secondClaimId = second.json?.entry?.find(
      (entry) => entry.resource?.resourceType === 'Claim',
    )?.resource.id;
    step('3. second $submit (for pagination)', second.status === 201);

    // 4. $review with a modify decision (partial-quantity approval is the
    // modify case, §spec-36), enriched with a reason, guarded by If-Match.
    const readBefore = await call('GET', `/fhir/R4/Claim/${claimId}`, { token: foster });
    const etag = readBefore.headers.get('etag');
    const reviewed = await call('POST', `/fhir/R4/Claim/${claimId}/$review`, {
      token: meridian,
      headers: { 'if-match': etag },
      body: {
        items: [
          {
            sequence: 1,
            decision: 'modify',
            approvedUnits: 2,
            reason: {
              coding: [
                {
                  system: 'http://terminology.hl7.org/CodeSystem/adjudication',
                  code: 'meets-policy',
                },
              ],
              text: 'Meets medical policy MP-12, quantity limited.',
            },
          },
        ],
      },
    });
    const reviewedItem = reviewed.json?.item?.find((item) => item.itemSequence === 1);
    const addedItem = reviewed.json?.addItem?.find((added) =>
      (added.itemSequence ?? []).includes(1),
    );
    step(
      '4. $review modify decision: approvedUnits + reason (If-Match honored)',
      reviewed.status === 200 &&
        Boolean(reviewedItem?.adjudication?.[0]?.reason) &&
        addedItem?.quantity?.value === 2,
    );

    // 5. The same If-Match is now stale — two reviewers racing.
    const stale = await call('POST', `/fhir/R4/Claim/${claimId}/$review`, {
      token: meridian,
      headers: { 'if-match': etag },
      body: { decision: 'approve' },
    });
    step('5. stale If-Match is 412', stale.status === 412);

    // 6. $inquiry returns Claim + ClaimResponse + the persisted attachments.
    const inquiry = await call('POST', '/fhir/R4/Claim/$inquiry', {
      token: foster,
      body: {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: `urn:uuid:${randomUUID()}`,
            resource: { resourceType: 'Claim', id: claimId },
          },
        ],
      },
    });
    const inquiryTypes = (inquiry.json?.entry ?? []).map((entry) => entry.resource?.resourceType);
    step(
      '6. $inquiry returns Claim + ClaimResponse + attachments',
      inquiry.status === 200 &&
        inquiryTypes.includes('Claim') &&
        inquiryTypes.includes('ClaimResponse') &&
        inquiryTypes.includes('DocumentReference') &&
        inquiryTypes.includes('Condition') &&
        !inquiryTypes.includes('Patient'),
      inquiryTypes.join(', '),
    );

    // 7. ClaimUpdate through Claim.related ONLY (the IG pattern): the payload
    // Claim carries no id; the target is named through the related reference.
    const updateBundle = buildSubmitBundle({
      date: SEED_DATES.demoServiceDate,
      code: '93458',
      claimId,
      updateViaRelated: true,
      updateCode: '70553',
    });
    delete updateBundle.entry.find((entry) => entry.resource?.resourceType === 'Claim').resource.id;
    const updated = await submit(foster, updateBundle);
    step('7. ClaimUpdate via Claim.related', updated.status === 200);

    // 8. Member self-access search with _count + pagination.
    const page1 = await call('GET', '/fhir/R4/Claim?patient=Patient/member-alice&_count=1', {
      token: alice,
    });
    const nextPage = (page1.json?.link ?? []).find((link) => link.relation === 'next');
    let page2 = null;
    if (nextPage) {
      const nextUrl = new URL(nextPage.url);
      page2 = await call('GET', `${nextUrl.pathname}${nextUrl.search}`, { token: alice });
    }
    step(
      '8. member search _count/page',
      page1.status === 200 &&
        page1.json?.total === 2 &&
        (page1.json?.entry ?? []).length === 1 &&
        page2?.status === 200 &&
        (page2.json?.entry ?? []).length === 1,
      `total=${page1.json?.total}, pages=${page2 ? 'followed' : 'none'}`,
    );

    // 9. Subscription + demo webhook receipt (proven via the audit log).
    // PAS Subscription profile shape: topic criteria, org-identifier
    // filter (§spec-58), full-resource payload content (§spec-62).
    const subscription = await call('POST', '/fhir/R4/Subscription', {
      token: foster,
      body: {
        resourceType: 'Subscription',
        status: 'active',
        reason: 'Demo: notify Riverside when claim responses change.',
        criteria: 'http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic',
        _criteria: {
          extension: [
            {
              url: 'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria',
              valueString: 'org-identifier=1902000001',
            },
          ],
        },
        channel: {
          type: 'rest-hook',
          endpoint: `${baseUrl}/demo/webhook`,
          payload: 'application/fhir+json',
          _payload: {
            extension: [
              {
                url: 'http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-payload-content',
                valueCode: 'full-resource',
              },
            ],
          },
        },
      },
    });
    // The ClaimUpdate re-pended the claim; approving again notifies the
    // subscription, and the demo webhook records receipt in the audit log.
    // The webhook audits ONLY after validating the IG notification shape —
    // a history Bundle wrapping a Parameters resource and the full PAS
    // Response Bundle (§spec-61) — and the audit entry names the delivered
    // ClaimResponse. So this step proves delivery AND IG format in one.
    const reapproved = await call('POST', `/fhir/R4/Claim/${claimId}/$review`, {
      token: meridian,
      body: { decision: 'approve', note: 'Final approval.' },
    });
    const notification = await waitForAuditEntry(
      (entry) => entry.action === 'subscription.notify.received',
    );
    const igShapeOk =
      Boolean(notification) &&
      notification.resourceType === 'ClaimResponse' &&
      notification.resourceId === reapproved.json?.id;
    step(
      '9. Subscription + IG-format notification receipt',
      subscription.status === 201 && reapproved.status === 200 && igShapeOk,
      igShapeOk ? `delivered ClaimResponse ${notification.resourceId}` : 'no well-shaped delivery seen',
    );

    // 10. Token revocation: the member token stops working immediately.
    const revoked = await call('POST', '/idp/revoke', { body: { token: alice } });
    const afterRevoke = await call('GET', '/fhir/R4/Claim', { token: alice });
    step(
      '10. revoke → immediate 401',
      revoked.status === 200 && revoked.json?.revoked === true && afterRevoke.status === 401,
    );

    // 11. FAM (additional information flow, §ainfo-1..7): pend the second
    // claim with an attachment request → the payer's $review creates a PAS
    // Task → the provider completes it via $submit-attachment → the
    // attachment surfaces in $inquiry. (Revocation in step 10 hit only the
    // member token; provider/payer tokens are unaffected.)
    const famReview = await call('POST', `/fhir/R4/Claim/${secondClaimId}/$review`, {
      token: meridian,
      body: {
        items: [{ sequence: 1, decision: 'pended', attachmentRequests: [{ code: '11526-1' }] }],
      },
    });
    const taskList = await call('GET', '/fhir/R4/Task', { token: foster });
    const famTask = (taskList.json?.entry ?? [])
      .map((entry) => entry.resource)
      .find((task) => task.reasonReference?.reference === `Claim/${secondClaimId}`);
    const attachment = famTask
      ? await call('POST', `/fhir/R4/Task/${famTask.id}/$submit-attachment`, {
          token: foster,
          body: {
            resourceType: 'DocumentReference',
            status: 'current',
            type: { coding: [{ system: 'http://loinc.org', code: '11526-1' }] },
          },
        })
      : null;
    const famInquiry = await call('POST', '/fhir/R4/Claim/$inquiry', {
      token: foster,
      body: {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: `urn:uuid:${randomUUID()}`,
            resource: { resourceType: 'Claim', id: secondClaimId },
          },
        ],
      },
    });
    const famTypes = (famInquiry.json?.entry ?? []).map((entry) => entry.resource?.resourceType);
    step(
      '11. FAM: pend → Task → $submit-attachment → $inquiry',
      famReview.status === 200 &&
        famTask?.status === 'requested' &&
        attachment?.status === 200 &&
        attachment.json?.status === 'completed' &&
        famInquiry.status === 200 &&
        famTypes.includes('DocumentReference'),
      famTask ? `task ${famTask.id.slice(0, 8)}… completed` : 'no task created',
    );

    // 12. Explicitly expired span: alice's Cascade coverage lapsed by DATE
    // (status still 'active', activeTo in the past). Every other check
    // passes — her Cascade member slice, the Summit↔Cascade participation,
    // the product — so the lapse alone must be the rejection. The sender
    // identifier is Summit's NPI: a claim can never impersonate another
    // office's sending system, so a mismatch would reject for the wrong
    // reason before coverage is even consulted.
    const raman = await getToken('dr.raman');
    const expired = await submit(
      raman,
      buildSubmitBundle({
        date: SEED_DATES.demoServiceDate,
        code: '80053',
        patient: { id: 'member-alice', memberValue: 'MB-CAS-0009' },
        insurer: 'org-cascade',
        provider: 'prov-raman',
        senderId: '1902000002', // Summit's NPI
      }),
    );
    step(
      '12. expired Cascade span rejects current service',
      expired.status === 400 &&
        /No active coverage/.test(expired.json?.issue?.[0]?.diagnostics ?? ''),
      `status ${expired.status}`,
    );
  } catch (error) {
    step('demo run', false, error.message);
    if (serverLog.trim()) {
      console.error('\nserver stderr:\n' + serverLog);
    }
  } finally {
    await new Promise((resolve) => {
      const timer = setTimeout(() => server.kill('SIGKILL'), 5000);
      server.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      server.kill('SIGTERM');
    });
    await rm(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\n${passCount} passed, ${failCount} failed`);
  process.exit(failCount === 0 ? 0 : 1);
}

main();