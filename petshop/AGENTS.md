# AGENTS.md — petshop example

Guidance for AI agents (and humans) working in `petshop/`. Read the root
`AGENTS.md` first; this file adds example-specific rules.

## What this is

A standalone Swagger Petstore example (OpenAPI 3.0, upstream spec v1.0.27)
built on SimpleExpress 2.x + Express 5. The API surface is defined entirely by
`openapi.json` and enforced by express-openapi-validator; requests and
responses speak both JSON and XML; auth is session-based (login issues a bare
token string; protected routes accept it via `api_key` header or
`petstore_auth` scopes); storage is plain files under the gitignored `data/`.
Full behavior documentation, including spec deviations from upstream, is in
`README.md`.

## Commands

All commands run from this folder:

```bash
npm install
npm start
npm test               # node --test (each test file runs in its own process)
npm run test:coverage  # c8, 90% gates on statements/branches/functions/lines
npm run lint           # ESLint 9 flat config (eslint.config.js)
```

There is no build step. Never add a database, Docker, or network service —
storage is files under `data/`.

## Hard rules

- **`openapi.json` is the contract.** Any change to the API surface updates the
  spec in the same commit. Divergences from the upstream swagger-petstore
  document (Apache 2.0) are recorded in README "Spec deviations from upstream
  Petstore" — keep that section truthful when you deviate.
- **Seeding happens only on first start** (`data/` absent → `FileStore.init()`
  seeds). Never seed over existing records; tests get a fresh temp `DATA_DIR`.
- **Store keys are filenames.** Every key derived from user input goes through
  `encodeKey` in `plugins/store.js` — its traversal guards are the only thing
  between a crafted id and a write outside `data/`. Never bypass them.
- **`sanitizeUser` is security-critical.** `plugins/respond.js` allowlists user
  fields on every response (strips password hashes, soft-delete markers, and
  any stray fields). New user fields stay invisible until added to the
  allowlist — that is the point.
- **Middleware ordering is filename ordering.** simpleexpress autoloads
  `middleware/` in name order: 00 access-logger → 01 security-headers →
  05 auth-rate-limit → 10 body → 20 openapi → 80 not-found → 90 errors.
  Renaming or renumbering a file silently reorders the stack.
- **Existence-hiding on /user:** non-owner (and deleted-account) lookups and
  mutations answer `404`, never `403` — the API must not confirm that another
  user exists.
- **Lint and coverage are gates.** `npm run lint` must stay clean, and c8
  enforces 90% on all four metrics (`.c8rc.json`, `all: true`).

## Test conventions

- Each test file creates its own temp `DATA_DIR` before importing anything
  (`mkdtemp` in `node:os.tmpdir()`), plus `NODE_ENV=test` (which also silences
  the access logger). Env must be set BEFORE the app/store modules are
  imported — the store initializes at import time.
- `SCRYPT_N` is floored at 4096 inside `plugins/passwords.js`
  (`MIN_N`), so tests never pay real KDF costs; don't lower the floor.
- `server.test.js` spawns `index.js` as a child and relies on graceful
  SIGTERM/SIGINT shutdown so c8 can attribute V8 coverage; keep the handlers.

## Gotchas

- **Express 5 async errors need explicit forwarding.** Async route handlers
  catch and `next(error)` themselves; a rejected promise without that hop
  becomes an unhandled rejection, not a 500.
- **XML arrives as strings.** `fast-xml-parser` runs with
  `parseTagValue: false` / `parseAttributeValue: false` on purpose
  (`plugins/respond.js`), so handlers receive raw strings and coerce via the
  spec's schemas — don't "fix" this by enabling auto-parsing.
- **Login returns a bare JSON string token** (the token itself, quoted) —
  that is the Petstore spec's shape, not a bug; `respond.send(..., 'string')`
  serializes it as a JSON string body.
- The four `npm audit` moderates are in the c8 dev-dependency chain (glob /
  minimatch via test-exclude). They are dev-only DoS advisories with no
  non-breaking fix; do not downgrade c8.