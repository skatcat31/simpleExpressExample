# AGENTS.md — priorAuth example

Guidance for AI agents (and humans) working in `priorAuth/`. Read the root
`AGENTS.md` first; this file adds example-specific rules.

## What this is

A standalone FHIR R4 (4.0.1) prior-authorization example modeled on the HL7 Da
Vinci PAS IG v2.2.1, built on SimpleExpress 2.x + Express 5. Full documentation
(including security model, HIPAA/OWASP mappings, and documented deviations
from the IG) lives in `README.md`. The build plan is in `plan.md`.

## Commands

All commands run from this folder:

```bash
npm install
npm start              # requires PA_ENC_KEY (see README)
npm test               # node --test (each test file runs in its own process)
npm run test:coverage  # c8, 90% gates on statements/branches/functions/lines
```

There is no lint step and no build step. Never add a database, Docker, or
network service — storage is encrypted files under the gitignored `data/`.

## Hard rules

- **Encryption is fail-closed.** Never make `PA_ENC_KEY` optional, never write
  unencrypted records, and never silently replace a corrupt IdP signing key
  (`idp/plugins/signing.js` fails loudly on purpose).
- **Identity links are seed-only.** No endpoint may mutate
  provider↔office, office↔plan, or member↔pay-span records. Tests mutate the
  store directly to prove per-request re-verification reacts.
- **Store ids ARE FHIR ids.** `Patient/member-alice`, `Practitioner/prov-foster`,
  `Organization/org-riverside`, `Coverage/coverage-{memberId}`,
  `PractitionerRole/role-{linkId}`. Claims/ClaimResponses/subscriptions get
  UUID ids. Keep that convention when adding records.
- **Errors split 401/403/404.** 401 = bad authentication, 403 = wrong
  scope/role, 404 = nonexistent OR not-your-resource (existence hiding —
  never leak existence of another tenant's resource). The FHIR surface always
  answers with OperationOutcome; everything else with plain JSON.
- **FHIR resources stay clean.** Internal bookkeeping (store state, audit
  references, adjudication internals) must never appear in a response resource.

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

## Gotchas

- **jose v6**: `generateKeyPair` takes the JWA id `'ES256'`;
  `setExpirationTime` needs relative strings (`'900s'`) — numbers are absolute
  epoch seconds.
- The audit log is hash-chained forward-only: deleting only the LAST line is
  undetectable. Documented limitation — don't claim tamper-evidence beyond it.
- `middleware/30-rate-limit.js` exports `pruneIdleBuckets` for tests; keep the
  cleanup interval `unref()`'d.
- System-date sensitivity: seeded pay spans straddle 2026–2027. Date-dependent
  tests must mutate the store (capture → mutate → restore) rather than rely on
  "today".
- The four `npm audit` moderates are in the c8 dev-dependency chain (glob /
  minimatch via test-exclude), matching petshop's pin. They are dev-only DoS
  advisories with no non-breaking fix; do not downgrade c8.