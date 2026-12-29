# Petstore v2 Implementation Plan

## Goal

Replace the hello-world example with a working Swagger Petstore 3 API built on
`simpleexpress` 2.x and release it as version **2.0.0**. Persistence is file based:
each data type lives in its own folder under `data/`, with one JSON file per record.
No database is used.

## Decisions

- ESM project (`"type": "module"`), Node.js 20+, CommonJS no longer used.
- `simpleexpress` 2.x (`createApp`, default exports, convention folders sorted by
  filename) with Express 5.
- Checked-in upstream `openapi.json` (Petstore 3.0, v1.0.27), kept verbatim for
  validation. Swagger UI receives a copy whose OAuth2 `authorizationUrl` points at
  the local implicit-grant login page.
- `express-openapi-validator` enforces requests, responses (JSON), and security.
- JSON and XML request/response bodies. XML is parsed before validation and
  serialized on output based on the `Accept` header.
- Full Petstore API mounted at `/api/v3` (pet, store, user, and image upload).
- Token auth: `/api/v3/user/login` creates a session token; protected operations
  accept it as `api_key` header or `Authorization: Bearer <token>`. A local
  `/api/v3/oauth/authorize` page implements the implicit flow for Swagger UI.
- Swagger UI served at `/docs`, spec served at `/openapi.json`.
- `data/` is gitignored; folders and seed records are created only when `data/`
  does not exist yet. `DATA_DIR` overrides the location for tests.

## Architecture

```text
index.js                 # server entry: listens on PORT (default 3000)
app.js                   # createApp(import.meta.dirname) and exports app
openapi.json             # upstream Petstore spec, untouched
data/                    # gitignored runtime storage
  pets/<id>.json
  orders/<id>.json
  users/<username>.json
  sessions/<token>.json
  uploads/<petId>/<file>
routes/
  docs/                  # /docs and /openapi.json
  oauth/                 # local implicit-grant login page
  pet/                   # /api/v3/pet
  store/                 # /api/v3/store
  user/                  # /api/v3/user
middleware/
  00-access-logger.js    # simple request logging example
  10-body.js             # JSON, urlencoded, raw binary, XML body parsing
  20-openapi.js          # express-openapi-validator + security handlers
  80-not-found.js        # after: true — negotiated 404 response
  90-errors.js           # after: true — negotiated JSON/XML errors
plugins/
  store.js               # file-backed collections, seeding, atomic writes
  auth.js                # session token issue/verify/revoke
  respond.js             # JSON/XML content negotiation and serialization
test/
  ...                    # node:test integration tests
```

## Milestones

Each milestone is implemented and committed on its own branch. Branches are stacked
so each builds on the previous milestone.

### M1 — Foundation and file storage
Branch: `milestone-1-foundation`
- Migrate to ESM and `simpleexpress` 2.x; bump version to `2.0.0`.
- Add dependencies and scripts (`start`, `test`).
- Remove the hello-world route and logger plugin.
- Add verbatim `openapi.json`.
- Implement `plugins/store.js` (collection folders, one JSON file per record,
  atomic writes, max-ID generation, first-start seeding) and `plugins/auth.js`
  (session files, token creation/validation/revocation).
- Add `app.js` / `index.js` bootstrap, update `.gitignore` for `data/`.
- Unit tests for storage and session behavior using a temporary `DATA_DIR`.

### M2 — Validation, XML, auth endpoints, and docs
Branch: `milestone-2-validation-auth`
- Body parsing middleware (JSON, urlencoded, raw octet-stream, XML via
  `fast-xml-parser`).
- `express-openapi-validator` middleware with request/response validation,
  security handlers for `api_key` and `petstore_auth`, and ignored docs/OAuth paths.
- `plugins/respond.js` for JSON/XML content negotiation.
- User login/logout endpoints and local implicit OAuth authorize page; session
  tokens returned from `/user/login` with rate-limit/expiry headers.
- Swagger UI at `/docs` and served spec at `/openapi.json`.
- Error formatting middleware for JSON and XML.
- Integration tests for login/logout, auth enforcement, validation errors, docs,
  and XML negotiation helpers.

### M3 — Pet API
Branch: `milestone-3-pet`
- Implement all `/api/v3/pet` operations: add, update, find by status, find by
  tags, get by ID, update by ID (query params), delete, and binary image upload.
- Store uploaded files under `data/uploads/<petId>/`.
- Integration tests covering JSON/XML, validation, security, upload, and 404s.

### M4 — Store API
Branch: `milestone-4-store`
- Implement `/api/v3/store/inventory` (counts derived from pets) and order
  create/get/delete.
- Integration tests for inventory auth, order defaults, persistence, JSON/XML.

### M5 — User API
Branch: `milestone-5-user`
- Implement user create, create-with-list, get/update/delete by username.
- Integration tests for CRUD, errors, XML, and persistence.

### M6 — Documentation, tests, and release polish
Branch: `milestone-6-release`
- Rewrite README for v2 with setup, auth walkthrough, curl examples, XML notes,
  data layout, project structure, and breaking changes.
- Add complete end-to-end test coverage across resources, seeding, restart
  persistence, and content negotiation.
- Final lint/format/build verification and release notes in README.

### M7 — Test coverage and CI gates
Branch: `milestone-7-coverage`
- Add edge-case and unit coverage for serialization, middleware, handler error
  paths, storage failures, OAuth validation, logout token handling, and server
  bootstrap.
- Add a `test:coverage` script using c8 with at least 90% coverage required for
  statements, branches, functions, and lines.
- Add a GitHub Actions workflow that runs the test suite on Node.js 20, 22, and
  24 and enforces the coverage gate on pushes and pull requests.
- Upload the generated `coverage/lcov.info` report as a CI artifact.

---

## Addendum — Hardened Security Directive (post-2.0.0)

The project now requires **hardened security and industry-standard user
protections** (OWASP-aligned). This supersedes constraints stated above;
milestones M1–M7 remain as the historical record of the v2 build.

- The decision to keep the checked-in upstream `openapi.json` **verbatim no
  longer holds**. The spec is intentionally modified to enforce the hardened
  behavior: credentials move from query parameters to a `POST` login body,
  user-account operations declare `security`, response schemas never expose
  passwords, and pet operations declare least-privilege scopes. Deviations are
  documented in the README ("Spec deviations from upstream Petstore").
- Industry-standard user protections now in force:
  - scrypt password hashing (self-describing records; startup migration of
    legacy plaintext); passwords are never returned in JSON or XML.
  - Authentication required on every `/user` operation except registration
    and login; update/delete are owner-only; access to another user's account
    returns `404` (no enumeration); there is no admin role.
  - Soft deletes: the record is marked, sessions are revoked immediately, and
    the account 404s everywhere thereafter.
  - Mass-assignment allowlists; ids are always server-assigned.
  - Opaque server-side sessions with `read:pets` / `write:pets` scopes;
    insufficient scope returns `403`.
  - Per-IP rate limiting on credential endpoints (`429` + `Retry-After`).
  - Baseline response security headers (CSP, `nosniff`, framing/referrer
    policies); `X-Powered-By` disabled; passwords redacted from access logs.
- Pets and orders remain a shared petstore catalog with no per-user ownership.
  That is a deliberate product decision (the canonical Petstore data model),
  not a security gap: all pet/store writes already require an authenticated,
  appropriately scoped session.
