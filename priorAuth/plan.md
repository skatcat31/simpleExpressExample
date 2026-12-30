# priorAuth — FHIR Prior Authorization Example (SimpleExpress)

Plan for a new standalone example in `priorAuth/`: a FHIR R4 prior-authorization API
modeled on the HL7 Da Vinci Prior Authorization Support (PAS) IG v2.2.1, with strict
JWT-based identity verification, HIPAA-aligned safeguards, OWASP best practices, and
file-based (no database, no Docker) storage under a gitignored `data/` folder.

## Locked decisions

| Decision | Choice |
|---|---|
| Folder | `priorAuth/` (confirmed, not a typo) |
| FHIR base | R4 (4.0.1) — matches PAS IG v2.2.1, US Core, CMS payer rules |
| FHIR base path | `/fhir/R4` (versioned path; multi-version convention, declared in CapabilityStatement) |
| PA modeling | Da Vinci PAS: `Claim` (`use=preauthorization`) + `ClaimResponse`, `POST /Claim/$submit` + `POST /Claim/$inquiry` |
| Payer decisions | Example-specific `POST /Claim/{id}/$review` operation (option B), clearly documented as outside the IG — stands in for "payer staff inside the PAS black box" |
| Identity | Built-in mock IdP as a SimpleExpress sub-app (issues ES256 JWTs, serves JWKS) |
| Lifecycle | Full: submit → pended → $review decide (approve/deny) → cancel/update via ClaimUpdate → inquire |
| Subscriptions | Minimal demo: Subscription CRUD + rest-hook delivery to a built-in demo webhook that logs to the audit trail |
| Roles | provider, payerReviewer, member (read-only). Admin roles dropped (link management is seed-only) |
| Link management | Seed-only: provider↔office, office↔plan, member↔pay-span records are seeded; mutations happen only in tests writing the store directly (demonstrates re-verification taking effect) |
| Member access | Standard FHIR search/read only: `GET /fhir/R4/Claim?patient={id}`, `GET /fhir/R4/ClaimResponse?patient={id}`, standard reads — self-only enforcement via token `member` claim (HIPAA §164.524 right of access; PAS §spec-52 identity-match spirit) |
| Reference reads | Read-only `GET /fhir/R4/{Patient,Coverage,PractitionerRole,Organization,Practitioner}/{id}` with role-scoped access checks |
| HIPAA-style safeguards | Audit controls (hash-chained), minimum necessary, object-level access control/IDOR prevention, AES-256-GCM encryption at rest (fail closed on missing `PA_ENC_KEY`), log redaction |
| Error semantics | 401 auth failures; 403 wrong scope/role (operation-level); 404 nonexistent OR not-your-resource (existence-hidden) |
| Conventions | Match petshop: ESM, Node ≥ 20, Express 5, simpleexpress 2.x, `node --test`, c8 with 90% gate, root CI auto-discovery, seeded demo data, gitignored `data/` |

## Architecture

```text
priorAuth/
  package.json            # name: priorauth-example; deps: express, simpleexpress, jose, ajv; dev: c8
  index.js                # entry; listens on PORT (default 3000)
  app.js                  # createApp(root); mounts idp/ and fhir/ sub-apps
  .c8rc.json              # 90% coverage gates
  AGENTS.md               # agent guidance for this example
  README.md               # full docs (quick start, roles, endpoints, security model, mappings)
  plan.md                 # this plan (copied in during scaffolding)
  idp/                    # SUB-APP: mock identity provider, mounted at /idp
    routes/
      10-token.js         # POST /idp/token — demo login (username/password) -> signed JWT
      20-well-known.js    # GET /idp/.well-known/jwks.json, /idp/.well-known/openid-configuration
    plugins/
      signing.js          # ES256 keypair: generated on first start into data/keys/ (0600, gitignored); JWKS export
  fhir/                   # SUB-APP: PAS API, mounted at /fhir/R4
    routes/
      10-metadata.js      # GET /fhir/R4/metadata — CapabilityStatement (all interactions/search params declared)
      20-claim.js         # POST /fhir/R4/Claim/$submit, POST /fhir/R4/Claim/$inquiry,
                          # GET /fhir/R4/Claim/{id}, GET /fhir/R4/Claim?patient={id}
      30-claim-response.js# GET /fhir/R4/ClaimResponse/{id}, GET /fhir/R4/ClaimResponse?patient={id}
      35-review.js        # POST /fhir/R4/Claim/{id}/$review — EXAMPLE-SPECIFIC (documented deviation)
      40-subscription.js  # /fhir/R4/Subscription CRUD (PAS profile, rest-hook channel)
      50-references.js    # read-only GETs for Patient, Coverage, PractitionerRole, Organization, Practitioner
    middleware/           # sub-app middleware (validation, error -> OperationOutcome)
    plugins/              # sub-app wiring that reuses common plugins via direct import
  routes/                 # main-app routes
    10-demo-webhook.js    # POST /demo/webhook — subscription rest-hook receiver (logs + audits)
    20-health.js          # GET /healthz
  middleware/             # main app, numbered: 00-access-logger, 05-security-headers,
                          # 10-body (JSON, size limit), 20-jwt-verify, 30-rate-limit,
                          # 80-not-found, 90-errors (OperationOutcome / JSON)
  plugins/                # COMMON plugins (auto-loaded into app.locals.plugins AND imported
                          # directly by sub-apps/routes; file-backed singletons)
    crypto.js             # AES-256-GCM record encryption; PA_ENC_KEY fail-closed; atomic writes
    store.js              # file-backed collections under data/, seeding on first start
    identity.js           # identity-link verification plugin (see below)
    audit.js              # hash-chained append-only audit log (encrypted), verify() helper
    passwords.js          # scrypt hashing (petshop pattern), constant-time verify
    tokens.js             # jose wrappers: issue, JWKS fetch/cache, strict verify
  test/                   # node --test suites (see Testing)
  data/                   # gitignored (root .gitignore); encrypted records, keys/, audit/
```

Sub-app mounting happens in `app.js` (`createApp(join(root,'idp'))`, `createApp(join(root,'fhir'))`,
then `app.use('/idp', idpApp)` / `app.use('/fhir/R4', fhirApp)`), demonstrating SimpleExpress
sub-apps with common plugins shared via direct ESM import.

## Domain model (file store, one JSON record per entity, encrypted; seed-only)

| Collection | Key fields |
|---|---|
| `accounts` | id, username, scrypt passwordHash, roles[], status, links: practitionerId/officeId/payerOrgId/memberId |
| `offices` | id, name, identifier (NPI-style), address |
| `providers` | id, name, npi |
| `providerOfficeLinks` | providerId, officeId, role, activeFrom, activeTo?, status(active/terminated) |
| `members` | id, name, memberIds: [{payerOrgId, system, value}] ('MB' member identifier slices) |
| `plans` | id, payerOrgId (Organization), name |
| `planProducts` | planId, name, serviceCodes[] (CPT/HCPCS/NDC), priorAuthRequired |
| `planParticipations` | officeId, planId, contractId?, activeFrom, activeTo?, status |
| `paySpans` | memberId, planId, productId? (optional restriction), activeFrom, activeTo?, status(active/terminated), groupNumber? |
| `claims` | stored Claim resources + derived state (items, current ClaimResponse reference) |
| `claimResponses` | stored ClaimResponse resources |
| `subscriptions` | PAS-profile Subscription records |
| `audit` | `data/audit/audit.log.jsonl` — encrypted, hash-chained |
| `keys` | `data/keys/idp-signing.key` (0600) — IdP signing keypair |

Link/spans are never mutated by any endpoint; tests mutate the store directly to prove the
re-verification pipeline reacts (e.g., terminate a provider link → next $submit fails).
Pay-span permutation seeds must include: active, terminated mid-period, future-dated start,
gap between consecutive spans, overlapping spans (rule: any active span covering the service
date passes; latest active wins overlaps; terminated never passes), member without any span,
office without plan participation, provider without active office link.

## Authorization design (the core)

### Mock IdP
- ES256 keypair generated on first start (`data/keys/`, gitignored, 0600); public JWK published.
- `POST /idp/token`: demo login for seeded accounts → JWT with claims:
  `iss` (configurable, default `http://localhost:{PORT}/idp`), `aud` (`prior-auth-api`),
  `sub` (account id), `iat/nbf/exp` (15 min), `jti`, `scope` (space-delimited), `role`,
  and organizational link claims: `practitioner`+`office` (providers), `payer` (payer staff),
  `member` (members).
- Scopes per role (least privilege): provider → `pa.submit pa.inquire pa.subscribe`;
  payerReviewer → `pa.review pa.inquire`; member → `member.read`.

### Strict JWT verification (never trust claims alone)
- Bearer only; alg allowlist (ES256 only — no algorithm confusion), `kid` lookup from cached
  JWKS (cache TTL + refresh on miss), exact `iss`/`aud` match, `exp`/`nbf` with 30s leeway,
  `jti` present. Failures → 401 + OperationOutcome on the FHIR surface.
- Every request then re-verifies claimed links against the store (claims are hints; the store
  is the truth): provider office link active today, office↔plan participation active today,
  member pay span active and covering every item service date (or billablePeriod when items
  lack dates), product exists under the plan. Token claims must match the request context
  (Claim.provider == token practitioner/office; Claim.insurer == token payer; inquiry requires
  member-id + ordering/rendering-provider match per PAS §spec-52/53).

### Endpoint authorization matrix
| Endpoint | Required |
|---|---|
| `POST /fhir/R4/Claim/$submit` (new request) | `pa.submit`; provider re-verification (link + participation + spans); Claim.provider/patient/insurer must match token |
| `POST /fhir/R4/Claim/$submit` (update/cancel via ClaimUpdate) | same, plus Claim must belong to submitter's office/patient context; denied requests cannot be updated (new request required, PAS Additional Notes #2) |
| `POST /fhir/R4/Claim/$inquiry` | `pa.inquire`; right-to-know: member id + provider NPI match; suppress irrelevant results with OperationOutcome warning (PAS §spec-49/50); payerReviewer may inquire within their own plan |
| `POST /fhir/R4/Claim/{id}/$review` | `pa.review`; token payer must own the claim's insurer; approve/deny/pended per item |
| `/fhir/R4/Subscription` CRUD | `pa.subscribe` (create); owner-org check on read/update/delete |
| `GET /fhir/R4/Claim{,Response}?patient=` + reads | `member.read`; caller's own Patient only (token `member` claim match → else 404) |
| Reference GETs (Patient/Coverage) | `member.read`, own resources only |
| Reference GETs (PractitionerRole/Organization/Practitioner) | provider: own office/practitioner; payerReviewer: own plan's requestors |
| `GET /healthz`, `/idp/**`, `/fhir/R4/metadata` | public (metadata public per FHIR convention) |

### Error semantics (confirmed)
401 = missing/invalid/expired token · 403 = valid token, wrong scope/role for the operation ·
404 = resource nonexistent or not in caller's context (existence-hidden for IDOR safety).
FHIR surface always answers with OperationOutcome.

### PAS bundle validation ($submit)
- JSON only; first entry Claim with required pattern `use=preauthorization`, `status=active`.
- Bundle rules per PAS: each unique resource once, fullUrl `urn:uuid:` unique, referenced
  resources present and resolvable, resource type whitelist (Claim, ClaimResponse, Patient,
  Coverage, Practitioner, PractitionerRole, Organization, Location, MedicationRequest,
  DocumentReference, QuestionnaireResponse, Condition, Encounter...), supportingInfo sequence
  unique, items' productOrService required, unknown elements ignored (§spec-25).
- Hand-rolled structural validation + ajv schemas for token/login and Subscription payloads.
- Violations → 4xx + OperationOutcome (FHIR errors); never leak internals in diagnostics.
- Principle: FHIR resources are the clean public projection; internal bookkeeping (store
  metadata, audit references, working adjudication state) never appears in a FHIR resource.

### Lifecycle
1. Provider `$submit` → Claim stored; ClaimResponse generated synchronously with items
   `pended` (reviewAction extension).
2. Payer reviewer `$review` → items approved/denied (adjudication + reviewAction extension);
   subscriptions targeting the submitter org receive a rest-hook notification at the demo
   webhook (logged + audited).
3. Provider `$submit` with ClaimUpdate → cancel whole request (certificationType=3), cancel
   items (infoCancelled), modify/add items (infoChanged); denied requests cannot be updated.
4. `$inquiry` returns current ClaimResponse state (PAS Inquiry Response Bundle).

### Member access (compliance rationale)
Standard FHIR only — R4-standard `patient` search parameters on Claim and ClaimResponse,
standard searchset Bundles and reads, all declared in the CapabilityStatement. HIPAA
§164.524 (right of access) contemplates patients obtaining their own PHI; PAS §spec-52
permits non-submitter access to a PA response on identity match. Ownership enforcement:
token `member` claim must match the resource's Patient (else 404). Members see their own
full resources (right of access, not minimum-necessary-limited); "nothing internal" is
guaranteed structurally — internals never live in FHIR resources, and cross-member data is
unreachable.

## Security safeguards

- **Encryption at rest (fail closed):** `PA_ENC_KEY` (32-byte base64) required; app refuses to
  start without it (tests inject ephemeral keys; README shows `openssl rand -base64 32`).
  AES-256-GCM per record (iv + tag + ciphertext), atomic tmp+rename writes. Audit log encrypted
  too (chain hashed over plaintext before encryption).
- **Audit controls:** append-only hash-chained JSONL (`data/audit/audit.log.jsonl`); entry =
  {seq, ts, prevHash, actor(sub/role), action, resourceType, resourceId, outcome}; hashes
  SHA-256 over canonicalized entry. `verify()` exposed (used by tests). Identifiers only, no
  PHI values (minimum necessary even in audit).
- **Minimum necessary:** response shaping strips internal fields; never echo credentials or
  secrets; third-party disclosures limited to what each role needs.
- **IDOR/object-level authz:** every read/write checks caller authority against the store;
  401/403/404 split as above.
- **Log redaction:** access logger redacts Authorization headers, never logs request bodies or
  PHI; error responses generic.
- **Rate limiting:** strict on `/idp/token` (per IP, sliding window, 429 + Retry-After);
  moderate global API limit per IP.
- **Headers:** nosniff, X-Frame-Options DENY, Referrer-Policy no-referrer, COOP/CORP same-origin,
  minimal CSP, X-Powered-By disabled. No CORS headers (same-origin example). No cookies → no CSRF.
- **Passwords:** scrypt (petshop pattern) for demo account credentials.
- **OWASP mapping in README:** ASVS V2/V3/V4/V5/V8/V13/V14 + API Security Top 10 (BOLA, broken
  auth, excessive data exposure, lack of resources & rate limiting) cross-referenced to code.
- **HIPAA mapping in README:** §164.312(a)(1) access control, (b) audit controls, (c) integrity
  (hash chain + meta.versionId), (d) person/entity authentication, (e)(1) transmission security
  (documented as TLS-in-production), (a)(2)(iv) encryption at rest, §164.502(b) minimum
  necessary, §164.524 right of access (member endpoints). Explicit note: design alignment with
  synthetic data, not certification; BAAs etc. out of scope.

## Testing (node --test, c8 ≥ 90% statements/branches/functions/lines)

- JWT matrix: expired, bad signature, wrong alg, wrong iss/aud, unknown kid, missing claims.
- Link re-verification permutations: terminated/expired/future/gapped/overlapping spans,
  missing participation, wrong office/plan, member without span; store-level link termination
  takes effect on the next request (no admin endpoints — tests mutate the store directly).
- $submit validation: OperationOutcome for every PAS rule violation; bundle edge cases.
- Full lifecycle e2e: submit → pended → $review → approved/denied → inquiry → cancel/update;
  subscription notification delivered + audited.
- Member search/read: self-only ownership enforcement (404 on other members' resources),
  standard search semantics, CapabilityStatement declarations.
- IDOR matrix across every endpoint × role × resource ownership; 401/403/404 split tests.
- Audit: chain verify, tamper detection, redaction (no secrets/PHI in logs or responses).
- Crypto: round-trip, fail-closed without PA_ENC_KEY, atomic write behavior.
- Rate limiting, security headers, metadata CapabilityStatement, restart persistence.
- Temp DATA_DIR per suite; CI needs no changes (root workflow auto-discovers via package.json).

## Milestones

1. **M1 Scaffold:** folder, package.json (+lock), index.js/app.js, sub-app mounting, crypto+store
   plugins, seeding, .c8rc.json, health route. (Encryption fail-closed from day one.)
2. **M2 IdP sub-app:** signing keygen, JWKS, token endpoint, scrypt accounts, openid-configuration.
3. **M3 Main middleware:** security headers, redacted access logger, body limits, strict JWT
   verification, rate limiting, 404/error handlers (OperationOutcome-aware).
4. **M4 Identity plugin:** link/span/participation verification + request-context matching
   middleware (seed-only data; no management endpoints).
5. **M5 FHIR sub-app core:** metadata CapabilityStatement, $submit bundle validation, Claim
   storage, pended ClaimResponse generation.
6. **M6 Review + subscriptions:** $review operation, adjudication extensions, Subscription CRUD,
   rest-hook demo webhook delivery.
7. **M7 Inquiry + updates + reads:** $inquiry with right-to-know checks + suppression warnings,
   ClaimUpdate cancel/modify flows, denied-update rejection, Claim/ClaimResponse search + reads
   (member self-only), reference-resource read-only GETs.
8. **M8 Hardening:** audit plugin wired everywhere, minimum-necessary shaping, redaction audit
   pass, README HIPAA/OWASP mappings.
9. **M9 Quality:** tests to ≥ 90% all four metrics, README (quick start, roles, curl walkthrough,
   data layout, security model), AGENTS.md, root README entry, final CI run.

## Scaffolding note (plan mode)

The `priorAuth/` folder, AGENTS.md, README.md, and in-project plan.md are created when the user
switches to a build agent. This plan file lives at `/home/skatcat/.opencode/plan/priorAuth-plan.md`
until then and is copied into `priorAuth/plan.md` during M1.
