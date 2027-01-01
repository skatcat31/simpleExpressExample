# Da Vinci HRex Security & Privacy mapping

PAS v2.2.1 §spec-4 requires every system claiming conformance to comply with the
[Security and Privacy page of the Da Vinci HRex guide][hrex]. This document maps
each HRex requirement (sec-1 … sec-20 plus the Da Vinci Guiding Principles) onto
this example's implementation, requirement by requirement, with an honest verdict
for each. It is the ground truth behind the `spec-4` row of
`conformance-matrix.md`.

Ground truth: HRex v1.2.0 (STU 1.2) `security.html` and its linked Da Vinci
Guiding Principles, taken from the `HL7/davinci-ehrx` IG source.

**Verdict legend**

- ✅ implemented in this example, with code references below.
- 📄 documented simplification or example-scope limitation — the requirement is
  real, but the example implements less (or models it differently); see the row.
- ➖ not applicable to an example server: the requirement targets IG authors,
  deployment operations, or technologies this example deliberately does not use.

This is a training example with fictional data. Nothing here is legal advice or
a compliance claim for a production system.

## Summary

| Rule | Subject | Verdict |
| --- | --- | --- |
| sec-2 | Federal/state statutes & regulations | ➖ deployment obligation |
| sec-3 | CMS / ASTP-ONC technical standards | ➖ IG-author obligation |
| sec-4 | Da Vinci Guiding Principles | ✅ (to the extent applicable) |
| sec-5 | Consent / sensitive-information handling | 📄 modeled implicitly |
| sec-6 | More-protective trading-partner policies | ➖ no policy exchange |
| sec-7 | FHIR Security + Implementer's Safety guidance | ✅ mapped in detail below |
| sec-8 | Security labels / consent directives (MAY) | ➖ MAY, not implemented |
| sec-9 | TLS version per NIST SP 800-52 | 📄 deployment obligation |
| sec-10 | TLS per RFC 8705 | ➖ deployment obligation |
| sec-11 | Preferred authorization mechanisms | 📄 simplified OAuth 2.0 bearer |
| sec-12 | OAuth tokens tied to client certificate | ➖ no SMART/UDAP, no mTLS |
| sec-13…16 | mutual-TLS constraints | ➖ mTLS not used |
| sec-17 | Additionally protected information | ➖ out of example scope |
| sec-18 | Policy-based release without explicit request | 📄 static entitlement model |
| context 1 | Exchange without PHI (DoS protection) | ✅ rate limiting |
| context 2 | Token / internal-key exchange | ✅ + 📄 revocation nuance |
| sec-19 | Log all IDs, access rights, requests, exchanges | ✅ audit log |
| sec-20 | Verify requester's right of access | ✅ entitlement model |

## Statutes, regulations, and guiding principles

### sec-2 — federal and state statutes and regulations (SHALL)

➖ A deployment-level legal obligation, not a code property. The example runs on
fictional data; a production implementation must perform its own HIPAA/state-law
analysis. The README's "HIPAA alignment" section sketches the mapping for the
example's controls but explicitly disclaims legal advice.

### sec-3 — CMS / ASTP-ONC technical standards (SHALL)

➖ Directed at IG authors. For the record, this example uses the standards a
PAS-style server would: FHIR R4 4.0.1 JSON (§spec-11), OAuth 2.0 bearer tokens
signed ES256, JSON-only encodings. No certification claims are made.

### sec-4 — Da Vinci Guiding Principles (SHOULD)

✅ to the extent applicable to an example server:

- *Purpose of use*: payment/TPO prior authorization only — every surface exists
  to submit, decide, update, inquire about, or notify about a PA request.
- *Responder constrains scope of access*: the role/scope model plus office and
  member ownership checks are exactly this — responders (here, the example
  server) decide who sees what (`routes/fhir/middleware/10-auth.js`,
  `routes/fhir/routes/20-claim.js` entitlement checks).
- *Minimum necessary*: entitlement failures are existence-hidden (404 /
  suppressed inquiry entries), never a data leak; audit entries carry
  identifiers only, never PHI (`plugins/audit.js` header comment).
- *Data minimization*: there is no bulk/paging export beyond paginated search
  of one's own records, and no data is collected beyond what the flows need.

Not applicable within the example: DUA/BAA negotiation between trading partners
is a contracting artifact, not server behavior.

### sec-5 — consent and sensitive-information handling (SHALL)

📄 Modeled implicitly. Members get standard right-of-access surfaces over their
own records (walkthrough §7, README), and provider/payer access is scoped by
office/payer ownership. There is no explicit consent resource and no
sensitive-category flagging — the example's data is uniformly fictional. A
production payer would layer consent policy on top of the same entitlement
checks.

### sec-6 — more-protective trading-partner policies (SHOULD)

➖ No consent-policy or data-use-agreement exchange exists in this example, so
there is no partner policy to honor.

## FHIR clinical safety, security, and implementation guidance

### sec-7 — FHIR Security + FHIR Implementer's Safety guidance (SHOULD)

✅ The FHIR Security specification's topic list maps onto concrete controls:

| FHIR Security topic | This example |
| --- | --- |
| Communication security | TLS is a deployment concern (README security model + HRex sec-9 note); the demo binds plain HTTP on localhost only. |
| Authentication | ES256-only JWT allowlist; issuer/audience/expiry/signature verified per request against a configured JWKS (`plugins/tokens.js`, `routes/fhir/middleware/10-auth.js`). |
| Authorization / access control | Role + scope checks with a fail-closed per-role scope ceiling; per-request re-verification of provider↔office, office↔plan, member↔pay-span links; existence-hiding 404s; ClaimUpdate identity binding to the stored claim (AGENTS.md hard rules). |
| Audit | Hash-chained JSONL audit log with encrypted tail anchor; every mutation and every auth failure recorded (`plugins/audit.js`); `npm run verify-data` verifies the chain. |
| Digital signatures | Not used for resources (the example has no resource-signing story); the IdP signing key exists solely to sign JWTs and is stored encrypted, fail-closed. |
| Attachments | Body size hard-limited (64kb, `middleware/10-body.js`); subscription delivery is SSRF-guarded to the server's own origin. |
| Input validation | Ajv schemas on every body; the strict bundle validation pipeline for `$submit`/`$inquiry`/ClaimUpdate (`routes/fhir/validate-bundle.service.js`); traversal-safe id shapes before they reach the store (`isSafeId`). |

FHIR Implementer's Safety checklist, mapped:

- *Error handling*: 4XX always answers OperationOutcome on the FHIR surface;
  5XX answers with an EMPTY body (§spec-39 — a transient failure must not imply
  a clinical state); no stack traces leak; 404 never confirms existence.
- *Graceful degradation / retries*: `$submit` is idempotent by design
  (resubmission of the same bundle is accepted), and the 5XX-bodyless rule
  exists precisely so clients may safely resubmit.
- *Safety over liveness*: validation runs BEFORE any persistence; a partially
  invalid bundle never half-writes (bundle validation completes, then the whole
  record is persisted in one step).

## Security/privacy-related technologies (labels, consent directives)

### sec-8 — security labels and consent directives (MAY)

➖ MAY-level with no regulatory requirement behind it; the DS4P/labeling stack
is out of example scope. Organizations that need it negotiate it between trading
partners, per HRex.

## Exchange security

### sec-9 — TLS per NIST SP 800-52 (SHOULD)

📄 Deployment obligation. The example server binds plain HTTP because the demo
runs on localhost with ephemeral ports and tests boot it in-process. **Any real
deployment must terminate TLS (current release per NIST SP 800-52 Rev. 2) in
front of this server** — the README says the same. Nothing in the application
layer assumes or requires plaintext beyond that boundary.

### sec-10 — TLS implemented per RFC 8705 (SHALL)

➖ Same boundary as sec-9: cipher/profile choices are the deployment's, not
application code's.

### sec-11 — preferred authorization mechanisms (SHOULD)

📄 This example uses a simplified OAuth 2.0 bearer-token flow:
`POST /idp/token` exchanges username/password for a signed ES256 JWT (no SMART
App Launch browser flow, no FAST, no SMART backend-services client
authentication, no mTLS). The token model itself is standard bearer semantics;
the issuance flow is a demo stand-in for whatever mechanism a production
deployment picks from the HRex list.

### sec-12 — OAuth tokens tied to the client certificate (SHALL)

➖ Applies when using OAuth *through SMART or UDAP with mTLS*. This example
uses neither, so there is no certificate to bind; tokens are bearer tokens
(whoever presents a valid, unrevoked token is authenticated). A production
deployment adopting SMART App Launch or UDAP would add the certificate binding
at its TLS/auth layer.

### sec-13 … sec-16 — mutual-TLS constraints (SHALL)

➖ mutual TLS is not used (see sec-12), so the PKI-mTLS / URI-signing /
token-binding constraints have nothing to attach to.

## Additionally protected information

### sec-17 — release of additionally protected information (SHALL)

➖ No 42 CFR Part 2 / state-protected-category modeling exists; all data is
fictional. The entitlement machinery (scope + ownership checks) is the place a
production system would hook category-aware release rules.

### sec-18 — policy-based release without explicit patient request (SHALL)

📄 Release here is governed by a static entitlement model (role scopes +
office/member/payer ownership, re-verified per request) rather than a
configurable organizational policy engine, and there is no "break-glass" flow.
The check itself — *is this requester entitled to this record at all, right
now?* — is exactly what sec-20 requires and is implemented in full.

## Security contexts

### Exchange without PHI (token endpoint, health, metadata)

Context 1.2 ("access restrictions … to protect the site"): ✅ the IdP token
endpoint is rate-limited per IP (default 10/min) and everything else has a
global per-IP limit (default 300/min), both answering `429` + `Retry-After`
(`middleware/30-rate-limit.js`). `/fhir/R4/metadata` and the IdP health probe
are public by FHIR/OAuth convention and carry no PHI.

### Exchange of a token or internal key

Context 3 ("access rights are inherent in the token"): ✅ tokens are opaque
JWTs whose claims (role, scope, account id) drive every later entitlement
decision, and the revocation denylist makes revocation effective immediately
despite JWT statelessness. 📄 Nuance: `POST /idp/revoke` proves *possession of
the token*, not client authentication (no client secret exists in this example)
— documented in the README security model. The IdP signing key never leaves
the server encrypted at rest.

### Exchange of PHI for TPO (the FHIR surface)

#### sec-19 — log all IDs, access rights, requests, and exchanges (SHALL)

✅ Every audit entry is `{seq, ts, prevHash, actor:{sub, role}, action,
resourceType, resourceId, outcome}` — identifiers only, never PHI values or
credentials (`plugins/audit.js`). Mapped to HRex's four objects:

| HRex object | Where it lands |
| --- | --- |
| IDs | `resourceType`/`resourceId` on every resource-touching action; `actor.sub` always present. |
| Access rights | `actor.role` on every entry; the scope ceiling rejects over-broad tokens (`401` + `auth.failed`); token issuance records the granted role. |
| Requests | `auth.failed` (bad signature, bad scope, revoked, missing) and `token.issued` failures (bad credentials, disabled account). |
| Exchanges | `claim.submitted`, `claim.updated`, `claim.cancelled`, `claim.inquired`, `claim.reviewed`, `task.requested`, `task.attachmentSubmitted`, `subscription.created/updated/deleted`, `subscription.notify.sent` (delivery outcome included), `token.issued`, `token.revoked`. |

Integrity: the log is a forward-only SHA-256 hash chain; every append pins the
chain head in an encrypted tail anchor, so truncation/deletion is detectable
(`npm run verify-data`). Honest limitation (README): an adversary holding
`PA_ENC_KEY` can forge the anchor — the chain raises the bar, it is not a
hardware root of trust.

#### sec-20 — verify the requester's right of access (SHALL)

✅ This is the example's core discipline:

- Token claims are *hints*; every request re-reads provider↔office,
  office↔plan, and member↔pay-span records from the store, so a revoked link
  invalidates outstanding tokens immediately (AGENTS.md "per-request
  re-verification").
- Members may read/search only their own Patient's resources; everyone else
  gets existence-hidden 404s.
- Provider access is office-bound (owning office only); payer review is
  payer-bound; `$inquiry` suppresses non-entitled entries without leaking why
  (§spec-50 warning + contact line), and TRN-form inquiries additionally
  require the patient to match the stored claim (§spec-53).
- ClaimUpdates bind to the *stored* claim's member/payer and re-validate
  changed items against the stored context — a bundle valid for one member can
  never mutate another's claim (the context-swap attack is pinned by
  `test/authorization.test.js`).

## What this example deliberately does not implement

Collected here so a reader can see the boundary in one place (each item also
appears where it matters — README deviations, matrix rows):

1. **TLS/mTLS and certificate-bound tokens** (sec-9…16): deployment concerns;
   the demo binds HTTP on localhost.
2. **SMART App Launch / FAST / UDAP** (sec-11/12): simplified OAuth bearer
   issuance instead.
3. **Consent resources, security labels, 42 CFR Part 2 handling** (sec-5/8/17):
   fictional data, no sensitive-category model.
4. **Configurable organizational release policy / break-glass** (sec-18):
   static entitlement model instead.
5. **Resource-level digital signatures**: no signing story for FHIR resources;
   the IdP key signs JWTs only.

## Cross-references

- `README.md` — security model, HIPAA alignment, OWASP practices, documented
  deviations.
- `AGENTS.md` — hard rules (the invariants that keep the above true).
- `conformance-matrix.md` — `spec-4` row (this document is its evidence).

[hrex]: http://hl7.org/fhir/us/davinci-hrex/security.html