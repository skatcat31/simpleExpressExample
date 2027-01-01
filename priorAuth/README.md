# Prior Authorization API (FHIR R4)

A working **FHIR R4 (4.0.1) prior-authorization API** modeled on the HL7 Da Vinci
Prior Authorization Support (PAS) IG v2.2.1, built on
[`simpleexpress`](https://www.npmjs.com/package/simpleexpress) 2.x and Express 5.
It implements the standard PAS transaction flow (`Claim` with
`use=preauthorization` + `ClaimResponse` via `$submit`/`$inquiry`), a member
self-access surface, rest-hook subscriptions, and a built-in mock identity
provider — with strict JWT verification, per-request identity re-verification,
HIPAA-aligned safeguards, and OWASP practices throughout. Everything is
persisted as **encrypted files** (no database, no Docker).

- FHIR base URL: <http://localhost:3000/fhir/R4>
- CapabilityStatement: <http://localhost:3000/fhir/R4/metadata>
- Mock IdP token endpoint: `POST /idp/token`
- Mock IdP revocation endpoint: `POST /idp/revoke`
- JWKS: <http://localhost:3000/idp/.well-known/jwks.json>

## Requirements

- Node.js 20 or newer
- npm
- `openssl` (to generate the encryption key)

## Quick start

All commands below run from this example's directory (`priorAuth/`):

```bash
npm install
export PA_ENC_KEY=$(openssl rand -base64 32)   # REQUIRED — the app fails closed without it
npm start
```

The server listens on port `3000` by default. Set `PORT` to change it and
`DATA_DIR` to store runtime data somewhere other than `./data` (gitignored):

```bash
PORT=8080 DATA_DIR=/var/lib/priorauth npm start
```

To exercise the whole walkthrough without touching real data: `npm run demo`
(spawns a throwaway server with an ephemeral key and prints a ✓/✗ line per
step).

`PA_ENC_KEY` must decode to exactly 32 bytes (AES-256-GCM key). The app refuses
to start without it and never writes unencrypted records. All record files are
stored as `v1.<iv>.<tag>.<ciphertext>` (base64), which allows future key
rotation without ambiguity.

On first start, when the data directory is new, the app creates the collection
folders and seeds organizations, plans, participation agreements, practitioners,
members with coverage pay-spans, provider↔office links, and demo accounts
(passwords are scrypt-hashed, never plaintext). Seeding only happens when the
data directory is new. The IdP signing keypair is generated on first use and
stored encrypted at `data/keys/idp-signing.key` (0600). **A corrupt signing key
file is never silently replaced** — the app fails loudly instead, because a
silent re-key would invalidate every issued token without warning.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PA_ENC_KEY` | *(required)* | Base64-encoded 32-byte AES-256-GCM key for records at rest |
| `PORT` | `3000` | Listen port |
| `DATA_DIR` | `./data` | Storage root (gitignored) |
| `IDP_ISSUER` | `http://localhost:<PORT>/idp` | JWT `iss` claim accepted on verification |
| `IDP_AUDIENCE` | `prior-auth-api` | JWT `aud` claim accepted on verification |
| `IDP_JWKS_URL` | `<issuer>/.well-known/jwks.json` | JWKS endpoint (allowlist; cached 60s) |
| `PA_PUBLIC_BASE_URL` | derived from `PORT` | Public origin used in the subscription SSRF allowlist and in pagination `link` URLs |
| `PA_RATE_TOKEN_PER_MIN` | `10` | Per-IP limit on `POST /idp/token` |
| `PA_RATE_GLOBAL_PER_MIN` | `300` | Per-IP limit on all other routes |
| `PA_SUPPRESSION_CONTACT` | `1-800-555-0114` | Contact line appended to `$inquiry` suppression warnings (§spec-50 alternative mechanism) |
| `SCRYPT_N` / `SCRYPT_R` / `SCRYPT_P` | `16384` / `8` / `1` | scrypt work factor for passwords |

### Demo accounts

Password for every demo account: `demo-password`.

| Username | Role | Identity |
| --- | --- | --- |
| `dr.foster` | provider | Dr. Foster at Riverside Family Practice (`prov-foster` @ `org-riverside`) |
| `dr.alvarez` | provider | Dr. Alvarez at Riverside (`prov-alvarez` @ `org-riverside`) |
| `dr.raman` | provider | Dr. Raman at Summit Specialty (`prov-raman` @ `org-summit`) |
| `payer.meridian` | payerReviewer | Meridian Health Plan reviewer (`org-meridian`) |
| `member.alice` | member | Alice on Meridian PPO (`member-alice`) |
| `member.omar` | member | Omar on Meridian HMO (`member-omar`) |
| `member.lena` | member | Lena on Cascade Basic (`member-lena`) |

The seed data intentionally includes historical links (a terminated
provider↔office link, a terminated office↔plan participation) so tests can
prove terminated relationships are rejected.

All seeded dates are anchored at **first start** (when `data/` is created),
never to wall-clock literals: active coverage spans ±6 months around the
anchor, renewal spans start 7 months out, and one span (alice × Cascade
Basic) is deliberately **expired by date** — status still `active`,
`activeTo` in the past — so date-based lapse can be demonstrated and
tested (`npm run demo`, step 12). Delete `data/` to re-anchor.

## Walkthrough

Every step below is also scripted end-to-end by `npm run demo`, which spawns
a throwaway server (ephemeral key, temp data dir, free port) and prints a
✓/✗ line per step.

### 1. Get a token

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/idp/token \
  -H 'content-type: application/json' \
  -d '{"username":"dr.foster","password":"demo-password"}' | jq -r .access_token)
```

The token is an ES256 JWT carrying `sub`, `role`, `scope`, and **hint claims**
for the account's identity links (`practitioner` + `office` for providers,
`payer` for reviewers, `member` for members). Tokens live 15 minutes.

### 2. Submit a prior authorization

`POST /fhir/R4/Claim/$submit` takes a Bundle (type `collection`) whose FIRST
entry is the `Claim` (§spec-12), followed by its supporting resources. The
bundle is validated against the PAS submission shape before any business
checks: profile-required elements must be present, every reference must
resolve within the bundle, and no entry may be orphaned (§spec-13/14/18/20).
The server then re-verifies every claimed link against the store — claims are
hints, the store is truth:

```bash
# Service dates must fall inside the seeded coverage window (spans are
# anchored at first start, ±6 months around it) — use today:
TODAY=$(date -u +%F)

curl -s -X POST 'http://localhost:3000/fhir/R4/Claim/$submit' \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "$(cat <<EOF
  "resourceType": "Bundle", "type": "collection",
  "entry": [
    { "fullUrl": "urn:uuid:55555555-5555-4555-8555-555555555555",
      "resource": { "resourceType": "Claim", "status": "active", "use": "preauthorization",
        "identifier": [{ "system": "urn:trnorg:9012345678", "value": "TRN-0001" }],
        "type": { "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/claim-type", "code": "professional" }] },
        "priority": { "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/process-priority", "code": "normal" }] },
        "patient": { "reference": "Patient/member-alice" },
        "insurer": { "reference": "Organization/org-meridian" },
        "provider": { "reference": "Practitioner/prov-foster" },
        "created": "${TODAY}T10:00:00Z",
        "billablePeriod": { "start": "$TODAY", "end": "$TODAY" },
        "insurance": [{ "sequence": 1, "focal": true, "coverage": { "reference": "Coverage/coverage-member-alice" } }],
        "item": [{ "sequence": 1,
          "category": { "coding": [{ "system": "https://codesystem.x12.org/005010/1365", "code": "3", "display": "Consultation" }] },
          "productOrService": { "coding": [{ "system": "http://www.ama-assn.org/go/cpt", "code": "93458" }] },
          "locationCodeableConcept": { "coding": [{ "system": "https://www.cms.gov/Medicare/Coding/place-of-service-codes/Place_of_Service_Code_Set", "code": "11", "display": "Office" }] },
          "extension": [
            { "url": "http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-serviceItemRequestType",
              "valueCodeableConcept": { "coding": [{ "system": "https://codesystem.x12.org/005010/1525", "code": "SC", "display": "Specialty Care Review" }] } },
            { "url": "http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-certificationType",
              "valueCodeableConcept": { "coding": [{ "system": "https://codesystem.x12.org/005010/1322", "code": "I", "display": "Initial" }] } }
          ],
          "servicedDate": "$TODAY" }] } },
    { "fullUrl": "urn:uuid:11111111-1111-4111-8111-111111111111",
      "resource": { "resourceType": "Patient", "id": "member-alice",
        "identifier": [{ "system": "http://example.org/fhir/member-id", "value": "MB-MER-0001" }] } },
    { "fullUrl": "urn:uuid:22222222-2222-4222-8222-222222222222",
      "resource": { "resourceType": "Organization", "id": "org-meridian" } },
    { "fullUrl": "urn:uuid:33333333-3333-4333-8333-333333333333",
      "resource": { "resourceType": "Practitioner", "id": "prov-foster" } },
    { "fullUrl": "urn:uuid:44444444-4444-4444-8444-444444444444",
      "resource": { "resourceType": "Coverage", "id": "coverage-member-alice", "status": "active",
        "beneficiary": { "reference": "Patient/member-alice" },
        "payor": [{ "reference": "Organization/org-meridian" }],
        "identifier": [{ "system": "http://example.org/fhir/member-id", "value": "MB-MER-0001" }] } }
  ]
}
EOF
)"
```

What gets verified (any failure → `400` OperationOutcome with `diagnostics`):

- the bundle conforms to the PAS submission shape: first entry is the Claim,
  profile-required elements are present (Claim identifier/TRN, focal coverage,
  item category + location + request-type/certification extensions), every
  reference resolves in-bundle, and clinical entries are declared through
  `Claim.supportingInfo` (§spec-12/13/14/18/20/23/25);
- the token's practitioner/office links exist and are **active** (store, not token);
- the member identifier resolves to a member record, and the office↔plan and
  member↔pay-span links hold;
- the member has an **active pay span covering every item service date**
  (`servicedDate`/`servicedPeriod`, else `billablePeriod` as fallback);
- the service code is a product of the resolved plan;
- the submitting office participates in the resolved plan.

New submissions answer `201` with the PAS **response bundle**: the pended
`ClaimResponse` first (under `urn:uuid:<its id>`, with a `Bundle.identifier`
and `timestamp`), then the stored `Claim` echoed under the fullUrl its request
entry used, then every resource the response and the Claim reference — each
keeping the fullUrl and identifier it had in the request (§spec-30/33).

### 3. Reviewer decides

The PAS IG deliberately treats the payer backend as a black box, so this
example adds an **example-specific** operation, declared in the CapabilityStatement:

```bash
REVIEWER=$(curl -s -X POST http://localhost:3000/idp/token \
  -H 'content-type: application/json' \
  -d '{"username":"payer.meridian","password":"demo-password"}' | jq -r .access_token)

curl -s -X POST "http://localhost:3000/fhir/R4/Claim/$CLAIM_ID/\$review" \
  -H "authorization: Bearer $REVIEWER" -H 'content-type: application/json' \
  -d '{"decision":"approve","note":"Meets medical policy"}'
```

`decision` is one of `approve`/`deny`/`pended`/`modify` (whole claim), or
`items` with per-item `decision` values
(`{ "items": [{ "sequence": 1, "decision": "deny" }] }`).
Both may be combined; on overlapping items the whole-claim decision wins.
Optional enrichment: per-item `approvedUnits` (integer ≥ 0) is only valid with
`modify` — a partial-quantity approval *is* the modify case (§spec-36) — and
lands as a `ClaimResponse.addItem` linked by itemSequence (with the authorized
detail in the `itemAuthorizedDetail` extension); per-item `reason`
(CodeableConcept) lands as `adjudication.reason`, and a whole-claim `decision`
accepts a shared `reason`. Plain decisions without reasons stay valid.
Decisions land as per-item adjudications carrying the PAS `reviewAction`
extension with the X12 306 code (`approve`→A1 'Certified in total',
`deny`→A3 'Not Certified', `pended`→A4 'Pending', `modify`→A6 'Modified';
ClaimUpdate cancels land as C 'Cancelled'); certified decisions (A1/A6) also
carry a stable authorization number. Decisions bump the `ClaimResponse`
version.

### 4. Inquire

Any entitled party (the submitting office, the payer, the member) can query:

```bash
curl -s -X POST 'http://localhost:3000/fhir/R4/Claim/$inquiry' \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{ "resourceType": "Bundle", "type": "collection",
        "entry": [{ "fullUrl": "urn:uuid:00000000-0000-4000-8000-000000000000",
                    "resource": { "resourceType": "Claim", "id": "'"$CLAIM_ID"'" } }] }'
```

Each entry is answered or answered-with a suppressed `OperationOutcome` warning
entry (entitlement failures never leak why; the warning carries the configured
`PA_SUPPRESSION_CONTACT` line as its alternative mechanism, §spec-50). The
response bundle carries the `ClaimResponse` first (§spec-44), then the entitled
`Claim`s echoed under their request fullUrls, then any attachments persisted at
submit time (see the deviations note).

Entries address a claim by `id` or by TRN `identifier`. TRN-form entries must
also carry a `patient` reference matching the stored claim's patient (§spec-53);
because updates never rotate TRNs here, a TRN search always returns the current
authorization response (§spec-47/48). An entry may carry `item`s with
`productOrService` codes as a service filter (§spec-43): the claim matches only
when one of its items' product codes intersects the requested set, and the
data-absent-reason `not-applicable` code (or no codings) means no filter.
Non-matching claims are silently excluded — the filter is client intent, not
access control, so exclusions are not counted as suppressed.

### 5. Update (ClaimUpdate transaction)

Re-submit `$submit` targeting the original claim — either by carrying its
`Claim.id` or through a `Claim.related` entry naming it (the IG pattern, which
also requires the target Claim to be included in the bundle). Items carry PAS
extensions (`infoChanged` / `infoCancelled`, or `certificationType=3` to
cancel the whole request). Updates answer `200`. Denied/cancelled claims
cannot be updated (`409`).

Updates are bound to the **stored** claim: the bundle's patient/insurer must
match the claim's member/payer, and changed items are re-validated against the
stored member and plan (current store state). A bundle that validates for a
different member or payer is rejected (`400`) even within the same office.
Any practitioner at the owning office may submit the update — the audit trail
records the actual actor. Cancels skip coverage re-validation on purpose
(lapsed coverage is a primary reason to withdraw a request).

### 6. Subscriptions and the demo webhook

Subscriptions follow the PAS Subscription profile (§spec-54..62): `criteria`
is fixed to the PAS subscription topic, the org filter rides the
`backport-filter-criteria` extension on `criteria` (§spec-58), and the
payload-content marker is fixed to `full-resource` (§spec-62).

```bash
curl -s -X POST http://localhost:3000/fhir/R4/Subscription \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{
        "resourceType": "Subscription",
        "status": "active",
        "reason": "Notify when claim responses change.",
        "criteria": "http://hl7.org/fhir/us/davinci-pas/SubscriptionTopic/PASSubscriptionTopic",
        "_criteria": { "extension": [ {
          "url": "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria",
          "valueString": "org-identifier=1902000001" } ] },
        "channel": {
          "type": "rest-hook",
          "endpoint": "http://localhost:3000/demo/webhook",
          "payload": "application/fhir+json",
          "_payload": { "extension": [ {
            "url": "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-payload-content",
            "valueCode": "full-resource" } ] } } }'
```

The filter names the sending system(s) whose claims this subscription
watches: `org-identifier=<id>[,<id>…]`, where each id is a sending-system
identifier. A subscription may only be created or updated by a provider
whose office identifier matches every id in its filter (§spec-59), and only
its creator can read, update (`PUT`), or delete it.

Delivery matches on the submitting office's identifier: `$submit` captures
the claim's `interchangeSenderID` (X12 ISA06) from its
`TransmissionIdentifiers` extension, validates it against the submitting
office's own organization identifier, and freezes it on the claim record.
Every active subscription whose filter contains that id is notified when a
ClaimResponse changes (submit, update, cancel, `$review`). Claims submitted
without the extension carry no sender id and never match (§spec-58).

Notifications follow the IG's PAS Subscription Notification example: a
`history` Bundle wrapping a `Parameters` resource (`subscription`, `topic`,
`type=event-notification`, `notification-event` parts with `event-number`,
`timestamp`, `focus`) and the full PAS Response Bundle — ClaimResponse plus
the Claim it adjudicates (§spec-61).

**SSRF guard:** endpoints are restricted at creation time to this server's
own origin (`PA_PUBLIC_BASE_URL` plus localhost/127.0.0.1 on `PORT`), so the
only reachable receiver is the built-in `/demo/webhook`. Delivery is
fire-and-forget and audited; failures are recorded, never thrown.

### 7. Member self-access (HIPAA §164.524)

Members read only their own resources via standard FHIR patterns:

```bash
ALICE=$(curl -s -X POST http://localhost:3000/idp/token \
  -H 'content-type: application/json' \
  -d '{"username":"member.alice","password":"demo-password"}' | jq -r .access_token)

curl -s "http://localhost:3000/fhir/R4/Claim?patient=Patient/member-alice" -H "authorization: Bearer $ALICE"
curl -s "http://localhost:3000/fhir/R4/ClaimResponse?patient=member-alice" -H "authorization: Bearer $ALICE"
curl -s http://localhost:3000/fhir/R4/Patient/member-alice -H "authorization: Bearer $ALICE"
curl -s http://localhost:3000/fhir/R4/Coverage/coverage-member-alice -H "authorization: Bearer $ALICE"
```

Bare ids and `Patient/{id}` references are both accepted for the `patient`
search parameter. Anyone else's resources answer `404` — existence is hidden.

### 8. Search parameters and pagination

Claim and ClaimResponse searches support:

| Parameter | Form | Meaning |
| --- | --- | --- |
| `patient` | `Patient/{id}` or bare id | the member the resource belongs to |
| `created` | `YYYY-MM-DD`, optionally `ge`/`le`/`gt`/`lt`-prefixed | created-date filter |
| `insurer` | `Organization/{id}` or bare id | payer organization filter |
| `_count` | integer (default 20, max 100) | page size |
| `page` | opaque cursor from the previous response's `link` | next page |

```bash
# Claims created from today onward (a freshly seeded store's claims are "now"):
curl -s "http://localhost:3000/fhir/R4/Claim?created=ge$(date -u +%F)&_count=1" \
  -H "authorization: Bearer $TOKEN"
```

Bundles carry `total` (the FULL match count, not the page size) and a `link`
array; a `next` link appears only when more pages exist, and it is built from
the configured public base URL — never from the request's `Host` header. The
`page` cursor is opaque base64url: treat it as a token, not a number.
Repeated query parameters (`?created=…&created=…`) are rejected `400`. All of
these are declared in the CapabilityStatement.

### 9. Requesting additional information (FAM)

A reviewer can pend a claim while asking for more documentation — the FHIR
form of the X12 278 Response's attachment requests (§ainfo-2). A pended item
may carry `attachmentRequests`: LOINC attachment codes (system defaults to
`http://loinc.org`), X12 755 PWK01 codes, or the single `102089-0`
questionnaire code:

```bash
curl -s -X POST "http://localhost:3000/fhir/R4/Claim/$CLAIM_ID/\$review" \
  -H "authorization: Bearer $REVIEWER" -H 'content-type: application/json' \
  -d '{"items":[{"sequence":1,"decision":"pended","attachmentRequests":[
        {"code":"11526-1"},
        {"system":"https://codesystem.x12.org/005010/755","code":"15"},
        {"code":"102089-0"}]}]}'
```

Per §ainfo-7 the server creates one PAS **Task** per request type (PWK01 /
LOINC / questionnaire). Each task conforms to the PAS Task profile: the TRN
identifier, `intent: order`, a PASTaskCodes code, the payer's identifier as
requester/owner, a `reasonReference` to the claim, and `payer-url` /
`attachments-needed` (or `questionnaire-context`) inputs — each line-bound via
the `serviceLineNumber` extension. The questionnaire TRN comes from the item's
`itemTraceNumber` extension, else the claim's TRN (§ainfo-3), and acts as the
DTR context id: the seeded sample Questionnaire `TRN-102089-0001` stands in
for the payer's DTR library.

The provider completes a task with **`$submit-attachment`** (the
example-specific stand-in for CDex's operation):

```bash
TASK_ID=$(curl -s "http://localhost:3000/fhir/R4/Task?for=member-alice&status=requested" \
  -H "authorization: Bearer $TOKEN" \
  | jq -r '.entry[].resource | select(.code.coding[0].code=="attachment-request-code") | .id' | head -1)

curl -s -X POST "http://localhost:3000/fhir/R4/Task/$TASK_ID/\$submit-attachment" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"resourceType":"DocumentReference","status":"current",
       "type":{"coding":[{"system":"http://loinc.org","code":"11526-1"}]}}'
```

Code tasks take a `DocumentReference` whose `type` carries one of the
requested LOINC codes (PWK01 tasks accept any document — the X12 755 code
list ships without an expansion); questionnaire tasks take a
`QuestionnaireResponse` whose `questionnaire` reference resolves to the
task's TRN-keyed Questionnaire. The resource is appended to the claim's
attachments (`$inquiry` surfaces it) and the task flips to `completed`. The
claim stays pended, so the reviewer decides whenever they like. Visibility
follows the usual rules: providers see their office's tasks, payer reviewers
see the tasks they created, and anyone else's tasks answer `404`.

## API surface

| Endpoint | Methods | Purpose |
| --- | --- | --- |
| `/healthz` | GET | Liveness (public, no PHI) |
| `/idp/token` | POST | Mock IdP: username/password → ES256 JWT |
| `/idp/revoke` | POST | Mock IdP: denylist a token until it expires (RFC 7009-style) |
| `/idp/.well-known/jwks.json` | GET | Public JWKS for token verification |
| `/fhir/R4/metadata` | GET | CapabilityStatement (PAS + example-specific `$review`) |
| `/fhir/R4/Claim/$submit` | POST | New preauthorization or ClaimUpdate |
| `/fhir/R4/Claim/$inquiry` | POST | Right-to-know inquiry |
| `/fhir/R4/Claim/{id}/$review` | POST | **Example-specific** payer decision |
| `/fhir/R4/Claim`, `/Claim/{id}` | GET | Search/read (office, payer, member scopes) |
| `/fhir/R4/ClaimResponse`, `/ClaimResponse/{id}` | GET | Search/read |
| `/fhir/R4/Subscription`, `/Subscription/{id}` | GET/POST/PUT/DELETE | Rest-hook subscriptions (PAS Subscription profile) |
| `/fhir/R4/Task`, `/Task/{id}` | GET | FAM additional-information requests (search: `status`, `for`) |
| `/fhir/R4/Task/{id}/$submit-attachment` | POST | **Example-specific** FAM completion (CDex stand-in) |
| `/fhir/R4/Questionnaire/{id}` | GET | FAM questionnaire library (TRN-keyed, read-only) |
| `/fhir/R4/Patient/{id}`, `/Coverage/{id}` | GET | Member self-resources |
| `/fhir/R4/Organization/{id}`, `/Practitioner/{id}`, `/PractitionerRole/{id}` | GET | Reference resources |
| `/demo/webhook` | POST | Demo subscription receiver (same-origin only) |

Store ids **are** FHIR ids: `Patient/member-alice`, `Practitioner/prov-foster`,
`Organization/org-riverside`, `Coverage/coverage-{memberId}`,
`PractitionerRole/role-{linkId}`, and FAM Questionnaires keyed by their TRN.
Claims, ClaimResponses, Subscriptions, and FAM Tasks get UUID ids.

## Error conventions

- `401` — authentication failed (bad/expired/revoked token, wrong
  issuer/audience/signature).
- `403` — authenticated but wrong scope or role.
- `404` — nonexistent **or** not-your-resource (existence hiding; a 403 would
  leak whether a resource exists).
- `409` — lifecycle conflict (e.g. updating a denied/cancelled claim).
- `412` — `If-Match` precondition failed (the resource changed since you read
  it; read it again and retry).
- `429` — rate limited, with `Retry-After`.

On the FHIR surface, `4XX` errors answer with `OperationOutcome` and `5XX`
answers with an **empty body** — PAS §spec-39: a 5XX is a temporary transaction
failure (service unavailable/timeout; resubmission may succeed) and the IG
forbids an OperationOutcome there. Every other route answers with plain JSON.

## Security model

- **Identity verification.** ES256-only allowlist; issuer, audience, expiry, and
  signature verified on every request against the configured JWKS (cached 60s).
  Only `jti`, `sub`, `role`, and `scope` are required claims. A token whose
  `scope` claim exceeds its role's scope map is rejected `401` (fail-closed
  ceiling against a compromised or misconfigured issuer); downgraded subsets
  stay valid.
- **Per-request re-verification.** Token link claims are hints. Every request
  re-reads provider↔office, office↔plan, and member↔pay-span records from the
  store; a deleted or terminated link invalidates outstanding tokens
  immediately.
- **Token revocation.** `POST /idp/revoke` (RFC 7009-style, simplified: no
  client auth — token possession is the proof) verifies the presented token
  and denylists its `jti` until natural expiry; expired entries are purged
  lazily. The FHIR surface checks the denylist on every request, so a revoked
  token stops working immediately despite JWTs being otherwise stateless.
  Revocations are audited (`token.revoked`); denied uses are audited as
  `auth.failed` with outcome `revoked`.
- **ClaimUpdate identity binding.** An update bundle is re-verified against
  the store and must bind to the stored claim's member and payer — a bundle
  valid for member M1 can never mutate M2's claim, and changed items are
  re-validated against the stored member/plan, not the bundle's asserted
  context. The provider stays bound to the authenticated submitter; office-
  level authorization lets a colleague at the owning office act, audited as
  the actual actor.
- **Identifier and coverage consistency.** Member identifiers match on
  (system, value) — a coincidental value under another system resolves to
  nothing. On new submissions, every `Claim.insurance[].coverage` must resolve
  to a Coverage resource whose beneficiary is the claim's patient and whose
  payor includes the claim's insurer.
- **Encryption at rest.** AES-256-GCM, fail-closed on `PA_ENC_KEY`.
- **Passwords.** scrypt with a constant work factor even for unknown usernames
  (dummy verify) so timing cannot enumerate users.
- **Audit trail.** Hash-chained JSONL (`data/audit/audit.log.jsonl`) recording
  actor, action, resource ids, and outcome — identifiers only, never PHI.
  `verify()` reports `{valid, count, brokenAt, anchor}`. Forward-only chains
  cannot see tail truncation, so every append also pins the chain head in an
  encrypted tail anchor (`data/audit/chain-head.json`:
  `{headHash, count, ts, sig=HMAC-SHA256(head:count)}`) — truncation and
  whole-log deletion are detected (`anchor: 'mismatch'`). *Limitation:* an
  adversary holding `PA_ENC_KEY` can recompute and re-encrypt a forged
  anchor; the anchor raises the bar, it is not a hardware root of trust.
- **Rate limiting.** Per-IP token endpoint (10/min) and global (300/min), both
  env-tunable; `429` + `Retry-After`.
- **SSRF guard.** Subscription endpoints restricted to the server's own origin.
- **Configured origin.** Response `fullUrl`s are built from `PA_PUBLIC_BASE_URL`
  (or `PORT`-derived localhost) — the request's `Host` header is never echoed
  into responses or delivered data.
- **Headers.** Security headers middleware (`x-content-type-options`,
  `x-frame-options`, etc.); `x-powered-by` disabled.
- **Input validation.** Ajv schemas on every request body; strict bundle
  validation for `$submit` (FHIR id shape, reference resolution, required
  fields). Route `:id` parameters and the `patient` search parameter are
  checked against a traversal-safe id shape (dot-only ids like `..` rejected)
  before they can reach the store layer.
- **Da Vinci HRex mapping.** PAS §spec-4 requires compliance with the HRex
  Security & Privacy page; [`HRex-mapping.md`](HRex-mapping.md) maps every HRex
  requirement (sec-1…sec-20 plus the Da Vinci Guiding Principles) onto this
  implementation. One deployment note from it: **TLS termination (HRex sec-9/10)
  is the deployment's responsibility** — this example binds plain HTTP only
  because the demo runs on localhost; put it behind TLS (NIST SP 800-52) in any
  real deployment.

### HIPAA alignment (this example, not legal advice)

- §164.312(a)(2)(iv) encryption at rest — implemented as *required* (fail closed).
- §164.312(b) audit controls — hash-chained audit log with integrity verification.
- §164.524 individual access — members get standard FHIR search/read on their
  own Claim/ClaimResponse plus Patient/Coverage resources; others get 404s.
- §164.308(a)(1) access management — least-privilege scopes per role.

### OWASP practices

- Broken Access Control: role+scope checks on every route (with a fail-closed
  per-role scope ceiling), existence-hiding 404s, per-request link
  re-verification, ClaimUpdate identity binding to the stored claim.
- Cryptographic Failures: AES-256-GCM at rest, ES256 JWTs, scrypt passwords.
- Injection: no dynamic query building (file store keyed by id), Ajv-validated
  bodies, no `eval`/shell interpolation anywhere.
- SSRF: same-origin allowlist for subscription endpoints.
- Security Misconfiguration: fail-closed startup, security headers, no stack
  traces in responses, `x-powered-by` off.
- Identification & Authentication Failures: strict JWT validation, rate-limited
  token endpoint, no user enumeration via timing.

## Data integrity tooling

Two read-mostly scripts operate on an existing `DATA_DIR`. **Stop the server
first** — both assume single ownership of the data directory:

```bash
PA_ENC_KEY=... DATA_DIR=... npm run verify-data   # read-only integrity check
PA_ENC_KEY=<old> PA_NEW_KEY=<new> DATA_DIR=... npm run rotate-key [-- --dry-run]
```

- `verify-data` decrypt-probes every record (store collections, the IdP
  signing key) and verifies the audit chain including the tail anchor; exit
  code 0 = everything verifiable under the given key, 1 = any failure. It
  never writes.
- `rotate-key` re-encrypts every record under a new `PA_ENC_KEY`. It first
  verifies the old key decrypts *everything* (aborting before any write
  otherwise), then re-encrypts all records, the audit log, and the tail
  anchor atomically (temp file + rename), and finishes with a full
  verification pass under the new key. `--dry-run` performs the probe only.
  After a successful rotation, the new key is the only key that can read the
  data — keep the old key until you are sure.

## Documented deviations from the IG

- **`$review` is example-specific.** PAS v2.2.1 has no standard decision
  operation (payer backends are black boxes). This example adds
  `POST /Claim/{id}/$review`, declared as an extension in the CapabilityStatement.
  Its enrichment fields are example-specific too, but map onto standard R4
  elements: `approvedUnits` → `ClaimResponse.addItem.quantity` +
  `itemAuthorizedDetail` (the modify case, §spec-36/37),
  `reason` → `adjudication.reason`. Decision codes map onto X12 306
  (A1/A3/A4/A6/C) in the nested `reviewAction` extension.
- **FAM tasks are server-created (CDex stand-in).** The IG's additional
  information flow runs through CDex, which is out of scope here. The
  narrative places Task creation provider-side; this example instead
  materializes the 278-Response attachment requests as `profile-task`-shaped
  Tasks when `$review` pends an item with `attachmentRequests` — one Task per
  request type (§ainfo-7). `$submit-attachment` is example-specific too (the
  PAS package ships no OperationDefinition for it; the PASTempCodes `CDEX`
  code only names the flow): it takes ONE resource body, binds the kind
  strictly (code tasks → DocumentReference, questionnaire tasks →
  QuestionnaireResponse answering the task's TRN-keyed Questionnaire),
  requires solicited LOINC documents to carry a requested code in `type`
  (PWK01 tasks accept any DocumentReference — the IG's PWK01 value set ships
  without an expansion, so only its system is enforced), and appends the
  resource to the claim's attachments. FAM submissions fire no subscription
  notification: the ClaimResponse is untouched.
- **Task requester/owner is the payer identifier.** The profile's element
  shorts say "Provider ID — only send the identifier", but the FAM narrative
  and its mapping table state that `Task.requester.identifier` (and the
  owner) represent the PAYER id (`ClaimResponse.insurer.identifier[0]`); the
  narrative wins. `Task.status` uses the standard R4 codes `requested` /
  `completed` (the required `hrex-task-status` binding is not shipped with
  the IG package; these codes are valid under it too).
- **DTR is a seeded stand-in.** §ainfo-3's "DTR context id" is modeled as
  the Questionnaire's id itself: the example seeds one Questionnaire keyed
  by `TRN-102089-0001`, and `$submit-attachment` resolves a response's
  `questionnaire` reference against that library. There is no real DTR
  service, and the CommunicationRequest mapping (the IG example's shape) is
  documented, not implemented.
- **Office-level updates/cancels.** Any practitioner at the submitting office
  may update or cancel its claims (bound to the claim's member/payer, audited
  as the actual actor). This follows the X12 278 trading-partner model — the
  provider *organization* is the submitting party — and the IG's profiling of
  `Claim.provider` as Requestor Organization; the IG never restricts updates
  by individual user.
- **Cancels skip coverage re-validation.** `certificationType=3` keeps
  identity re-verification, office ownership, and the denied/cancelled 409
  rules, but does not require live coverage: lapsed coverage is a primary
  reason to withdraw a request, and neither PAS nor X12 278 conditions
  cancellation on coverage validity. Item updates keep full coverage
  validation against the stored claim.
- **Update targeting: `Claim.id` or `Claim.related`.** The IG pattern (§spec-65)
  names the target through a `Claim.related` entry whose `claim` reference must
  resolve to a Claim **included in the bundle** — both the `Claim/{id}` and the
  `urn:uuid` forms. This example additionally accepts the `Claim.id` form (the
  payload Claim carries the target's id, no `related` needed) as a documented
  deviation. When both forms appear they must agree; duplicate related entries
  naming the same target are tolerated (profile-claim-update caps `related` at
  1). Because the `Claim.id` form's payload and the echoed target legitimately
  share the target id, Claims are exempt from the §spec-14 duplicate-resource
  check; the Claim-specific rules (at most two Claims, the echo must BE the
  target) police that shape instead. `Claim.related` relationship codes are
  permissive (not validated).
- **TRN-based inquiry, no replacement numbers.** §spec-47/48 describe searches
  by a replaced reference number (X12 REF-NT/REF-BB); the IG's R4 package ships
  no extensions for those identifiers, and this example never rotates TRNs
  (ClaimUpdates mutate the stored claim and ClaimResponse in place), so a TRN
  search always resolves to the current authorization response. TRN lookups
  scan the store — a production server would index them. TRN-form entries must
  carry the matching patient (§spec-53); provider-side entitlement stays
  office-level (token identity) rather than a per-inquiry ordering/rendering
  NPI match.
- **supportingInfo is immutable across updates.** §spec-68 asks updates to
  carry all items *and* supportingInfo; this example enforces the item
  superset (additions allowed, omissions 400) but not the supportingInfo
  re-declaration — ClaimUpdates never mutate the stored attachments, so
  re-listing them would be pure ceremony.
- **`Claim.insurer` is required.** conf-14 says omitting profile-optional
  elements must not be a 4xx; this example still 400s without `Claim.insurer`
  because payer/plan resolution anchors on it, and inquiry/update bundles carry
  no Coverage to derive a payer from. (`priority` is base-R4-required, so
  requiring it is not a deviation; `billablePeriod` is optional as required.)
- **Supporting resources are persisted as attachments.** The IG bundles carry
  supporting resources alongside the Claim; this example additionally
  *persists* the clinical ones (DocumentReference, Condition,
  QuestionnaireResponse, MedicationRequest, Encounter, Location) as the
  claim's attachments, canonicalizing request-scoped `urn:uuid` references
  into durable `Type/id` forms. Identity resources (Patient, Coverage,
  Organization, Practitioner, PractitionerRole) are never copied — the store
  stays the truth. `$inquiry` returns Claim + ClaimResponse + attachments;
  ClaimUpdates never mutate or add attachments.
- **Plan tie-break.** When multiple plans could match, the resolver prefers
  plans where the submitting office has active participation over service-date
  ordering, then falls back to lexicographic plan id. (The IG leaves plan
  selection to the payer's business rules.)
- **Service-date fallback.** Items without `servicedDate`/`servicedPeriod` fall
  back to `billablePeriod` start/end for pay-span coverage checks.
  `billablePeriod` is optional (conf-14): a claim with no dates anywhere simply
  skips the date-based checks instead of failing.
- **Subscription lifecycle without a handshake.** The backport IG's handshake
  (`requested` → channel probe → `active`) is not implemented: a subscription
  is delivered to immediately (`status` defaults to `active`; a client may set
  `requested`/`off`, and `requested` subscriptions stay silent until updated
  to `active` via `PUT`). `error` is server-set only. The org filter
  (`backport-filter-criteria`, `org-identifier=<id>[,<id>…]`) is REQUIRED at
  create/update — §spec-58 gives it no other carrier in R4, and a
  filter-less subscription would have no delivery semantics. `channel.header`
  values are stored but not replayed on delivery (no demo consumer; avoids
  client-chosen headers on a server-originated request). The `topic`
  canonical is the IG's `PASSubscriptionTopic` artifact URL.
- **Sending-system identity is the office organization identifier.** §spec-58
  filters on the "sending system identifier" (X12 ISA06); this example defines
  it as the submitting office's organization identifier (seeded offices carry
  an NPI). `$submit` validates a claim's `interchangeSenderID` against the
  submitting office's own identifier — a claim cannot masquerade as another
  sending system, which would route its notifications to that org's
  subscriptions. Claims without the `TransmissionIdentifiers` extension never
  match org-identifier subscriptions (the extension is must-support but
  optional on the Claim profile). The value is frozen at `$submit`: updates
  and reviews cannot change which sending system a claim belongs to.
- **urn:uuid-only fullUrls, case-insensitive matching.** §spec-16 also allows
  the REST-URL form for `Bundle.entry.fullUrl`; this example accepts only
  `urn:uuid:<guid>` (stricter, documented deviation). `fullUrl` comparison is
  case-insensitive; the `urn:uuid:` *prefix* match for reference resolution is
  case-sensitive.
- **No X12 relay — FHIR-native end to end.** §spec-26..29 describe relaying the
  entire PAS Bundle to the payer as an X12 275 (BDS01 filter `B64`, format
  `HL`). This example is FHIR-native: no 278↔FHIR conversion, no 275 relay —
  the payer backend is a black box modeled by `$review` (above). X12 code
  systems appear only as coding inside FHIR elements (278 review actions, 755
  PWK01 attachment codes, 1322 certification types, 306 decisions).
- **Terminology bindings are enforced only where the IG enforces them.** The
  validator checks code *systems* and shapes where a profile or rule names
  them (X12 1322/1525 for certification/request type, the LOINC attachment
  value set, X12 306 review codes, PWK01 system) — but there is no general
  ValueSet-expansion or `vs()` binding validation; unknown codes inside an
  enforced system pass shape-only.
- **Retention (§spec-73) is satisfied by construction.** Pended
  authorizations must remain queryable for at least 6 months; this example
  never deletes claims or responses, so pended results stay queryable
  indefinitely. Retention/purge windows are operational policy, not app logic.
- **Dead defensive code.** A few branches (e.g. coverage-filter rejections that
  the seed data can never trigger) exist for defense in depth and are uncovered
  by tests by design.

## Tests

```bash
npm test               # node --test — 20 files, one boot per file
npm run test:coverage  # c8 with 90% gates on statements/branches/functions/lines
npm run lint           # ESLint 9 flat config (minimal recommended ruleset)
```

Test conventions: `test/helpers.js` `bootApp()` sets the environment (ephemeral
`DATA_DIR`, fresh `PA_ENC_KEY`, lowered scrypt work factor) and dynamically
imports the app — call it **exactly once per test file** (node --test runs each
file in its own process). Identity links and pay spans are seed-only: tests
mutate the store directly (capture → mutate → restore) to prove per-request
re-verification reacts. See `AGENTS.md` for the full set of rules.

Known dependency note: `npm audit` reports 4 moderate advisories in the c8
dev-dependency chain (glob/minimatch via test-exclude). They are dev-only DoS
advisories with no non-breaking fix; the pin matches the petshop example.

## Project layout

```
priorAuth/
├── index.js              # entry: listens, graceful SIGTERM/SIGINT shutdown
├── app.js                # SimpleExpress createApp (autoloader mounts routes/)
├── routes/               # domain folders, each self-mounting: index.js runs
│                         #   createApp(Router(), import.meta.dirname) and
│                         #   exports { path, router } for the root scan
│   ├── demo-webhook/     # /demo/webhook: subscription rest-hook receiver
│   ├── fhir/             # /fhir/R4: routes/ (operations) + middleware/ (auth,
│   │                     #   errors) + colocated *.service.js helpers (fhir,
│   │                     #   pas, fam, notify, validate-bundle, capability,
│   │                     #   search-params)
│   ├── health/           # /healthz: liveness probe
│   └── idp/              # /idp: mock IdP — colocated signing.js helper,
│                         #   routes/ (token, JWKS, discovery, revocation)
├── middleware/           # access log, security headers, body, rate limit, errors
├── plugins/              # store (encrypted FileStore), crypto, audit, identity,
│                         #   passwords, tokens
├── lib/                  # app-wide only: config, errors, seed data
├── test/                 # node --test suites + helpers
├── data/                 # gitignored runtime storage (encrypted)
├── plan.md               # the build plan
├── conformance-matrix.md # rule-by-rule IG conformance verdicts
├── HRex-mapping.md       # Da Vinci HRex security mapping (spec-4 evidence)
└── AGENTS.md             # rules for AI agents working in this folder
```