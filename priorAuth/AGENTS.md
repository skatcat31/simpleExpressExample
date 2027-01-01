# AGENTS.md — priorAuth example

Guidance for AI agents (and humans) working in `priorAuth/`. Read the root
`AGENTS.md` first; this file adds example-specific rules.

## What this is

A standalone FHIR R4 (4.0.1) prior-authorization example modeled on the HL7 Da
Vinci PAS IG v2.2.1, built on SimpleExpress 2.x + Express 5. Full documentation
(including security model, HIPAA/OWASP mappings, and documented deviations
from the IG) lives in `README.md`. Rule-by-rule IG conformance verdicts are in
`conformance-matrix.md`; the Da Vinci HRex security mapping (PAS §spec-4
evidence) is in `HRex-mapping.md`. The build plan is in `plan.md`.

## Commands

All commands run from this folder:

```bash
npm install
npm start              # requires PA_ENC_KEY (see README)
npm test               # node --test (each test file runs in its own process)
npm run test:coverage  # c8, 90% gates on statements/branches/functions/lines
npm run verify-data    # read-only: decrypt-probe every record + audit anchor check
npm run rotate-key     # re-encrypt all records under a new PA_ENC_KEY (stop server first)
```

`verify-data` and `rotate-key` need `DATA_DIR` (and for rotate-key,
`PA_ENC_KEY` + `PA_NEW_KEY`) in the environment; see README "Data integrity
tooling". They are excluded from c8 coverage (`scripts/**` in `.c8rc.json`).

There is no build step. Lint runs via ESLint 9 flat config (`npm run lint`;
`eslint.config.js`, minimal recommended ruleset) and is part of CI. Never add
a database, Docker, or network service — storage is encrypted files under the
gitignored `data/`.

## Hard rules

- **Encryption is fail-closed.** Never make `PA_ENC_KEY` optional, never write
  unencrypted records, and never silently replace a corrupt IdP signing key
  (`routes/idp/signing.js` fails loudly on purpose).
- **ClaimUpdates bind to the stored claim.** The update bundle's patient and
  insurer must equal the stored claim's member/payer (`bindUpdateIdentity` in
  `routes/fhir/routes/20-claim.js`), and changed items are re-validated against the
  STORED member/plan (`validateUpdatedItems`), never the bundle's asserted
  context. Do not route updates back through `resolveClaimContext` — that was
  the context-swap vulnerability (`test/authorization.test.js` pins it).
- **Cancel skips coverage on purpose.** `certificationType=3` keeps identity
  re-verification, office ownership, and denied/cancelled 409s, but skips
  coverage/pay-span re-validation (lapsed coverage is a primary reason to
  withdraw). Item updates keep full coverage validation. Don't "unify" the
  two paths.
- **Office-level updates, actor audited.** Any practitioner at the owning
  office may update/cancel (X12 278 trading-partner model); the provider stays
  bound to the authenticated submitter and the audit entry records the actual
  actor. This is intended (documented deviation), not a bug.
- **Scope ceiling is fail-closed.** `routes/fhir/middleware/10-auth.js` rejects tokens
  whose `scope` claim exceeds `SCOPES_BY_ROLE[role]` with 401; subsets stay
  valid. Don't relax it to a per-route check.
- **Never echo the Host header.** Response `fullUrl`s come from
  `publicBaseUrl()` (`lib/config.js`: `PA_PUBLIC_BASE_URL`, else PORT-derived
  localhost). Same for anything derived from request-supplied origins.
- **Member identifiers match on (system, value).** `identity.findMemberByMemberId`
  requires both; a bare value lookup was an identifier-collision vulnerability.
- **Route ids go through `isSafeId`** (`routes/fhir/fhir.service.js`): the FHIR id regex plus
  rejection of `.`/`..`, so traversal shapes answer 404/400 instead of
  surfacing store-layer 500s. The `patient` search parameter uses it too.
- **Validator pipeline contract.** `routes/fhir/validate-bundle.service.js` is the single gate
  for `$submit`/`$inquiry` bundle shape: pure functions (`validateSubmitBundle`
  → `{claim, entries, isUpdate, targetId}`, `validateInquiryBundle` → request
  list) that run FIRST — right after the scope check, before any store read or
  write — and fail fast on the first violation (`bad()` throws a 400 with
  `issueCode` + `expression`; one OperationOutcome issue, never a pile).
  Routes consume the parsed result directly; never re-parse a body inside a
  route, and never persist before validation completes. The validator is
  structural + profile only (urn:uuid-only fullUrls, PAS required elements,
  extension shapes, reference closure, §spec-14 dedup, ClaimUpdate flows);
  terminology bindings are never expanded offline — value SHAPES are enforced,
  and code membership only where the IG ships an offline-enumerable set (LOINC
  attachment codes, X12 system checks). New bundle rules belong in this file
  with §spec references, not in routes.
- **Identity links are seed-only.** No endpoint may mutate
  provider↔office, office↔plan, or member↔pay-span records. Tests mutate the
  store directly to prove per-request re-verification reacts.
- **Store ids ARE FHIR ids.** `Patient/member-alice`, `Practitioner/prov-foster`,
  `Organization/org-riverside`, `Coverage/coverage-{memberId}`,
  `PractitionerRole/role-{linkId}`. Claims/ClaimResponses/subscriptions get
  UUID ids. Keep that convention when adding records.
- **Errors split 401/403/404; 5XX is bodyless.** 401 = bad authentication, 403 = wrong
  scope/role, 404 = nonexistent OR not-your-resource (existence hiding —
  never leak existence of another tenant's resource). On the FHIR surface,
  4XX errors always answer with an OperationOutcome — except 5XX, which
  answers with an EMPTY body and no OperationOutcome (PAS §spec-39: a 5XX is
  a temporary service failure; resubmission may succeed, and the IG forbids
  an OperationOutcome there). Non-FHIR surfaces (IdP, demo) keep plain JSON.
- **PAS responses are bundles, ClaimResponse first.** `$submit` answers with a
  PAS response bundle (`pasResponseBundle`): ClaimResponse first under
  `urn:uuid:<its id>`, with `Bundle.identifier` (urn:uuid) + `timestamp`
  (profile-pas-response-bundle), then the stored Claim echoed under the
  fullUrl its request entry used, then every resource the ClaimResponse and
  the Claim reference — each echoed resource keeps the fullUrl and identifier
  it had in the request (§spec-30/31/33). The walk is reference-complete:
  attachments and identity resources appear in `$submit` responses when the
  request carried them, though they are never copied to the store.
  `$inquiry` answers with an inquiry response bundle: ClaimResponse first,
  then entitled Claims echoed under their request fullUrls, then the claims'
  attachments; identity resources still never surface there (documented
  deviation).
- **Inquiry composition rules.** `$inquiry` entries are addressed by `id` or
  by TRN `identifier` (§spec-47/48 — TRNs never rotate, so a TRN search always
  resolves to the CURRENT response; the lookup scans the store). TRN-form
  entries require a patient reference equal to the stored claim's patient
  (§spec-53 — a mismatch suppresses, it is not a 403). Inquiry `item`
  `productOrService` codings are a service filter (§spec-43): match by
  system+code intersection, data-absent-reason `not-applicable` (or no codings)
  means no filter, and non-matching claims are silently EXCLUDED — never count
  exclusions as suppressed (that would leak existence). Suppression warnings
  always carry the configured `suppressionContact()` line (§spec-50).
- **Update composition rules.** Item-level updates must list every stored item
  sequence — superset OK, omission is a 400 (§spec-68; supportingInfo is
  deliberately NOT enforced: updates never mutate stored attachments). An
  `infoCancelled` item must also carry `certificationType` 3 (§spec-70 — the
  unknown-sequence check wins over it). A whole-claim cancel (claim-level
  certType 3) cancels EVERY stored item regardless of what the bundle lists
  (§spec-67) and needs no per-item certificationType. `billablePeriod` is
  optional (conf-14): a claim with no dates anywhere skips the date-based
  checks instead of answering 4xx. Cancellation is monotonic: no update path
  removes a sequence from `state.cancelledItems` or re-adjudicates a
  cancelled item — the changed-items loop rejects cancelled sequences with a
  400, and items without an update marker are never written, so a later
  update cannot resurrect them (`test/hardening.test.js` pins it).
- **Subscriptions are topic-fixed, org-filtered, creator-scoped.** Every
  Subscription must conform to the PAS Subscription profile (§spec-57):
  `criteria` is the fixed PAS topic canonical, the org filter is REQUIRED
  (`backport-filter-criteria`, `org-identifier=<id>[,<id>…]`, §spec-58), and
  payload content is fixed `full-resource` (§spec-62 — reject id-only with a
  clean 400). Only the creator may read/update/delete (§spec-59), and filter
  ids must equal the creator's office organization identifier. Delivery
  matches the claim's frozen `state.interchangeSenderID` (validated at
  `$submit` against the submitting office's identifier — claims can never
  impersonate another sending system); claims without the extension never
  match. Notifications are the IG's shape: history Bundle `[Parameters,
  PAS Response Bundle]` (§spec-61) — never a bare resource. Don't relax the
  filter requirement or replay `channel.header` on delivery.
- **FAM tasks are payer-created, provider-completed.** `$review`
  pend-with-request creates one `profile-task`-shaped Task per request type
  (§ainfo-7, `routes/fhir/fam.service.js`): PWK01 codes (X12 755 — system enforced, codes
  shape-only, the IG value set ships no expansion), LOINC attachment codes
  (enforced against the shipped value set), and the single 102089-0 whose
  TRN (item-level `itemTraceNumber`, else the claim TRN) is the DTR context
  id keyed to the seeded Questionnaire library. `$submit-attachment` is
  `pa.submit` and office-bound (existence-hidden 404s); the kind binding is
  strict — code tasks take a DocumentReference whose `type` carries a
  requested LOINC code (PWK01 tasks accept any document), questionnaire
  tasks take a QuestionnaireResponse whose `questionnaire` resolves to the
  task's TRN-keyed Questionnaire. Attachments append to the claim's
  `state.attachments` ($inquiry surfaces them) and the task flips to
  `completed`; the claim stays pended. FAM submissions never fire
  subscription notifications (the ClaimResponse is untouched), and tasks are
  never created for non-pended decisions. Don't relax the LOINC
  solicited-document match or the TRN resolution order.
- **FHIR resources stay clean.** Internal bookkeeping (store state, audit
  references, adjudication internals) must never appear in a response resource.
- **If-Match is optional; mismatch is 412.** Concurrency-sensitive writes
  (`$submit` updates, `$review`) accept an optional `If-Match`; a version
  mismatch answers `412` (OperationOutcome, code `processing`) — never a
  silent last-write-wins. Precedence is fixed: 404 → 409 → 412 → 400.
- **Attachments are clinical entries only.** `$submit` persists
  DocumentReference/Condition/QuestionnaireResponse/MedicationRequest/
  Encounter/Location entries as the claim's attachments and canonicalizes
  urn:uuid references into durable `Type/id` forms. Identity resources
  (Patient, Coverage, Organization, Practitioner, PractitionerRole) are never
  copied — the store stays the truth. ClaimUpdates never mutate or add
  attachments.
- **Revocation is checked on every authenticated request.**
  `routes/fhir/middleware/10-auth.js` consults the `revokedTokens` denylist right
  after signature verification (401 + `auth.failed` audit). Never move the
  check before signature verification (only IdP-signed tokens can be on the
  list) and never cache it.
- **The audit anchor write is part of the audit queue.** `AuditLog.record()`
  appends the line and then pins the tail anchor in the same serialized step;
  a failed anchor write rejects that record loudly, but the queue recovers so
  one failure cannot poison later records.

## Test conventions

- `test/helpers.js` `bootApp()` sets env (ephemeral `DATA_DIR`, fresh
  `PA_ENC_KEY`, `SCRYPT_N=4096`), then dynamically imports `app.js` and listens
  on an ephemeral port. Because of module caching, **call `bootApp()` exactly
  once per test file** (node --test gives each file its own process).
- Env must be set BEFORE importing `app.js` — plugins (store, crypto, audit,
  signing) initialize at import time. Config getters (`lib/config.js`) read
  their env lazily at request time, so `IDP_ISSUER`/`IDP_JWKS_URL`/
  `PA_PUBLIC_BASE_URL` can be set after listen (bootApp does this).
- Non-rate-limit suites pass `PA_RATE_TOKEN_PER_MIN: '1000'` via
  `bootApp({ env: ... })` so they don't trip the limiter.
- `c8` config lives in `.c8rc.json` (90% gates, `all: true`). Do not pass a
  `--reporter` flag to c8 — it overrides the configured reporters. The
  `server.test.js` child inherits `NODE_V8_COVERAGE`, so `index.js` counts;
  `index.js` therefore must keep its graceful SIGTERM/SIGINT shutdown (a signal
  kill writes no V8 coverage).
- Uncovered-line maps drift after every source edit — re-derive them from the
  current files before writing targeted tests.
- `test/authorization.test.js` pins the attack surface (traversal, Host-header
  injection, scope ceiling, ClaimUpdate context swap, cancel-vs-update
  coverage semantics, Coverage/identifier consistency). It was written
  red-first against the pre-hardening code; keep it green when touching auth
  or claim routes.
- `test/hardening.test.js` pins the user-behavior/data-integrity layer:
  cancelled items survive later updates (no resurrection), resubmissions stay
  distinct requests, cancelled claims refuse FAM attachments, members are
  scope-denied on subscriptions on every interaction, deleted member records
  fail closed via the auth middleware (403, not route 404s), duplicated search
  params answer 400, and the 64kb body limit holds on $review,
  $submit-attachment, and Subscription. Keep it green when touching claim,
  update, review, task, or subscription routes.

## Gotchas

- **jose v6**: `generateKeyPair` takes the JWA id `'ES256'`;
  `setExpirationTime` needs relative strings (`'900s'`) — numbers are absolute
  epoch seconds.
- The audit log is hash-chained forward-only, so tail truncation is pinned by
  an encrypted tail anchor (`data/audit/chain-head.json`, written after every
  append; `verify()` reports it as `anchor: 'ok'|'missing'|'mismatch'|'corrupt'|'skipped'`).
  Honest limitation: an adversary holding PA_ENC_KEY can forge the anchor —
  don't claim tamper-evidence beyond that.
- `plugins/audit.js` loads the singleton log at import time (top-level await).
  Importing it with a wrong PA_ENC_KEY crashes at import — that's why
  `scripts/rotate-key.mjs` probes with the old key FIRST and imports the audit
  module only after the probe passes. Keep that ordering if you touch it.
- `middleware/30-rate-limit.js` exports `pruneIdleBuckets` for tests; keep the
  cleanup interval `unref()`'d.
- System-date sensitivity: seeded spans, links, and participations are
  anchored at seed time (first start), never to wall-clock literals. Tests,
  the demo, and docs must derive dates from `SEED_DATES` (exported from
  `lib/seed-data.js`, along with `addMonths`/`addDays` helpers) or from
  explicit store mutations (capture → mutate → restore) — never from
  hardcoded dates. Re-anchoring requires deleting `data/`.
- The four `npm audit` moderates are in the c8 dev-dependency chain (glob /
  minimatch via test-exclude), matching petshop's pin. They are dev-only DoS
  advisories with no non-breaking fix; do not downgrade c8.