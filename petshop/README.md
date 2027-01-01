# Petstore API v2

A working **Swagger Petstore 3** API built on
[`simpleexpress`](https://www.npmjs.com/package/simpleexpress) 2.x and Express 5.
It validates requests and JSON responses against the checked-in Petstore
OpenAPI document, supports both JSON and XML, and persists everything to plain
files with one JSON file per record.

- Interactive docs: <http://localhost:3000/docs>
- OpenAPI document: <http://localhost:3000/openapi.json>
- API base URL: <http://localhost:3000/api/v3>

## Requirements

- Node.js 20 or newer
- npm

## Quick start

All commands below run from this example's directory (`petshop/`):

```bash
npm install
npm start
```

Then open <http://localhost:3000/docs> (or <http://localhost:3000/docs/>).

The server listens on port `3000` by default. Set `PORT` to change it and
`DATA_DIR` to store runtime data somewhere other than `./data`:

```bash
PORT=8080 DATA_DIR=/var/lib/petstore npm start
```

On first start, when the data directory does not exist yet, the app creates the
collection folders and seeds three pets, one order, and two demo users:

| Username  | Password  |
| --------- | --------- |
| `user1`   | `password` |
| `theUser` | `12345`   |

Seeding only happens when the data directory is new. Existing records are
never overwritten on restart.

## Features

- Full Petstore 3 API under `/api/v3`: pet, store, user, and image upload.
- Request validation, JSON response validation, and security enforcement with
  `express-openapi-validator`.
- JSON and XML request/response negotiation.
- Swagger UI with a working **Authorize** button backed by a local implicit
  OAuth2 login page.
- Session tokens stored as files under `data/sessions/`, with a one-hour
  lifetime and revocation through `/api/v3/user/logout`.
- scrypt-hashed passwords (never stored or returned in plaintext), owner-only
  account modification, soft deletes, least-privilege token scopes, per-IP
  rate limiting on credential endpoints, and baseline security headers.
- Atomic file writes (write to a temp file, then rename), with no database.
- Access logging in normal runs (passwords redacted); suppressed when
  `NODE_ENV=test`.

## Authentication walkthrough

Most pet operations use the `petstore_auth` bearer security scheme. Obtain a
token from `POST /api/v3/user/login` with one of the demo accounts:

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/api/v3/user/login \
  -H 'Content-Type: application/json' \
  -d '{ "username": "user1", "password": "password" }' \
  | tr -d '"')
echo "$TOKEN"
```

> **Breaking change:** login credentials move from query parameters to the
> request body (`GET /api/v3/user/login` now returns 405). Credentials in URLs
> leak into logs and browser history.

The login response is a bare JSON string token. It also includes:

- `X-Rate-Limit: 1000`
- `X-Expires-After`: the session expiry timestamp

Send the token as `Authorization: Bearer $TOKEN`, or as the `api_key` header
where the spec requires `api_key` (for example `/store/inventory`). Both header
styles are also accepted on `GET /pet/{petId}`, matching the spec's alternative
security requirement. Sessions expire after one hour; logging out revokes the
session file.

### Token scopes (least privilege)

Sessions carry the scopes `read:pets` and `write:pets`. Reads on pet endpoints
require `read:pets`; writes require `write:pets`; a token missing a required
scope gets `403`. Request a lower-privilege token by adding `scope` (a
space-delimited list) to the login body; unknown scopes are rejected:

```bash
# Read-only token
curl -s -X POST http://localhost:3000/api/v3/user/login \
  -H 'Content-Type: application/json' \
  -d '{ "username": "user1", "password": "password", "scope": "read:pets" }'
```

Omitting `scope` grants all known scopes. The Swagger UI OAuth flow honors the
`scope` parameter the same way.

## Account security

- **Passwords** are hashed with scrypt (random 16-byte salt, self-describing
  `scrypt$N$r$p$salt$hash` records) at registration, update, seed time, and on
  startup migration of legacy plaintext records. Passwords are never returned
  in JSON or XML responses, and new passwords must be at least 8 characters.
- **User routes require authentication.** `POST /user` (registration) and
  `POST /user/login` are public; every other `/user` operation requires a valid
  session. `GET /user/{username}` is readable by any authenticated user;
  update and delete are restricted to the account owner (there is no admin
  role). Requests touching another user's account return `404 User not found`
  — the same response as a nonexistent username, so the API never confirms
  whether an account exists or who owns it.
- **Deletes are soft.** `DELETE /user/{username}` marks the record deleted,
  revokes all of its sessions immediately, and makes the account unreachable
  everywhere (404 on read/update/delete, invalid-credentials on login). The
  record itself is retained on disk.
- **No mass assignment.** Create/update accept only documented user fields;
  `id` is always server-assigned and unknown fields (including `deleted`
  markers) are stripped.
- **Brute-force throttling.** `POST /api/v3/user/login` and
  `POST /api/v3/oauth/authorize` are rate limited per IP (default 50 attempts
  per 15 minutes) and return `429` with `Retry-After` when exceeded.
- **Security headers** on every response: `Content-Security-Policy`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy` /
  `Cross-Origin-Resource-Policy: same-origin`, and `Permissions-Policy`. The
  `X-Powered-By` banner is disabled.

### Swagger UI authorization

1. Open <http://localhost:3000/docs>.
2. Click **Authorize**.
3. Click **Authorize** again under `petstore_auth` to open the local
   `/api/v3/oauth/authorize` page.
4. Sign in with `user1` / `password` (or `theUser` / `12345`).
5. Swagger UI receives the token through the implicit-flow redirect and keeps
   it available across page reloads.

The OAuth page only accepts same-origin `redirect_uri` values. The spec served
at `/openapi.json` is a copy of the checked-in `openapi.json` with the OAuth2
`authorizationUrl` rewritten to `/api/v3/oauth/authorize`.

> **Spec deviations from upstream Petstore:** the checked-in `openapi.json` is
> no longer verbatim. It was edited to match the hardened behavior: login is
> `POST` with a `LoginRequest` body (including the optional `scope` field),
> user-account responses use a `User` schema without the password field,
> request bodies use dedicated `UserInput` / `UserUpdate` schemas, user-account
> operations declare `security`, and pet operations declare least-privilege
> `read:pets` / `write:pets` scopes per operation.

## Spec provenance

`openapi.json` is derived from the upstream
[swagger-api/swagger-petstore](https://github.com/swagger-api/swagger-petstore)
document (Petstore OpenAPI 3.0, v1.0.27), which is licensed under Apache 2.0.
The checked-in copy has been modified as described in "Spec deviations from
upstream Petstore" above. This example's own code is MIT-licensed (see
`LICENSE.md`); the Apache 2.0 terms of the upstream specification document
are unaffected.

## curl examples

Set `TOKEN` as shown above. The examples use the seeded record with pet ID `1`.

```bash
# Read a pet (bearer token or api_key header)
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/v3/pet/1

# Find pets by status
curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:3000/api/v3/pet/findByStatus?status=available'

# Add a pet
curl -s -X POST http://localhost:3000/api/v3/pet \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Rex",
    "category": { "id": 9, "name": "Dogs" },
    "photoUrls": ["https://example.com/rex.jpg"],
    "tags": [{ "id": 9, "name": "playful" }],
    "status": "available"
  }'

# Update a pet
curl -s -X PUT http://localhost:3000/api/v3/pet \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "id": 1,
    "name": "doggie updated",
    "photoUrls": ["https://example.com/doggie.jpg"],
    "status": "pending"
  }'

# Upload an image using a raw binary body
curl -s -X POST \
  'http://localhost:3000/api/v3/pet/1/uploadImage?additionalMetadata=demo' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/octet-stream' \
  --data-binary @pet.png

# Delete a pet
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/v3/pet/3

# Store order, lookup, and inventory
curl -s -X POST http://localhost:3000/api/v3/store/order \
  -H 'Content-Type: application/json' \
  -d '{ "petId": 1, "quantity": 2 }'

curl -s http://localhost:3000/api/v3/store/order/1

curl -s -H "api_key: $TOKEN" \
  http://localhost:3000/api/v3/store/inventory

# User create, read, update, delete, and logout
# Registration is public; passwords must be at least 8 characters.
curl -s -X POST http://localhost:3000/api/v3/user \
  -H 'Content-Type: application/json' \
  -d '{
    "username": "newuser",
    "firstName": "New",
    "lastName": "User",
    "email": "new@example.com",
    "password": "secret123",
    "phone": "555-0101",
    "userStatus": 1
  }'

# Reads require a session; the response never includes the password.
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/v3/user/newuser

# Update and delete are owner-only (404 for anyone else).
curl -s -X PUT http://localhost:3000/api/v3/user/newuser \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "firstName": "Updated", "password": "newpass123" }'

curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/v3/user/newuser

curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/v3/user/logout
```

Per the Petstore spec, `/store/inventory` requires the `api_key` header. Store
order endpoints are public; registration and login are public; every other
user endpoint requires a valid session (owner-only for update and delete).
Pet endpoints require bearer auth with the appropriate scope, except
`GET /pet/{petId}`, which also accepts `api_key`.

## XML support

Send `Accept: application/xml` to receive XML responses, and use
`Content-Type: application/xml` for XML request bodies. JSON remains the default
when no preferred type is requested.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/xml' \
  http://localhost:3000/api/v3/pet/1
```

Pet XML uses the element names from the OpenAPI XML metadata. In particular,
`photoUrls` and `tags` are wrappers around repeated `photoUrl` / `tag`
elements, and numeric/boolean values are converted to their proper JSON types
before validation:

```xml
<pet>
  <name>XML Rex</name>
  <category><id>4</id><name>Cats</name></category>
  <photoUrls>
    <photoUrl>https://example.com/xml-rex.jpg</photoUrl>
  </photoUrls>
  <tags>
    <tag><id>5</id><name>calm</name></tag>
  </tags>
  <status>pending</status>
</pet>
```

Orders use `<order>`, users use `<user>`, list responses are wrapped in
`<pets>`, `<orders>`, or `<users>`, and errors are returned as:

```xml
<error><message>Pet not found</message></error>
```

Validation errors add an `<errors>` list with `<error><path>...</path><message>...</message></error>`
entries. `application/x-www-form-urlencoded` request bodies are also accepted
and type-coerced for operations whose spec allows form encoding.

## Data layout

Runtime data lives under `./data` (or `DATA_DIR`), which is gitignored:

```text
data/
  pets/<id>.json
  orders/<id>.json
  users/<username>.json      # URL-encoded on disk when needed
  sessions/<token>.json
  uploads/<petId>/<uuid>
```

Each record is a pretty-printed JSON file. Writes use a temporary file plus
rename so a crash cannot leave a half-written record. Uploaded images are
stored as opaque binary files under `data/uploads/<petId>/` and the API
response reports the saved relative path.

Delete the `data/` directory to reset the demo data; it will be rebuilt and
seeded on the next start. Back up `data/` to preserve state.

## Project structure

```text
index.js                  # HTTP server entry; listens on PORT (default 3000)
app.js                    # simpleexpress createApp(import.meta.dirname), exports app
openapi.json              # Petstore OpenAPI document, hardened (see deviations above)
plan.md                   # implementation milestone plan
.c8rc.json                # coverage reports and 90% minimum gates
.github/workflows/ci.yml  # test matrix and coverage pipeline
routes/
  docs/                   # /docs Swagger UI and /openapi.json
    index.js              # self-mounting domain entry: { path: '/', router }
    docs.service.js       # colocated OpenAPI handler (never scanned)
    routes/               # 10-openapi-json.js, 20-swagger-ui.js
  oauth/                  # local implicit-grant login page
    index.js              # self-mounting domain entry: { path: '/api/v3/oauth', router }
    oauth.service.js      # colocated form rendering and authorize handlers
    routes/               # 10-authorize.js (GET + POST /authorize)
  pet/                    # /api/v3/pet
    index.js              # self-mounting domain entry: { path: '/api/v3/pet', router }
    pet.service.js        # colocated handlers (never scanned)
    routes/               # one module per endpoint, numbered for mount order
  store/                  # /api/v3/store (same shape as pet/)
  user/                   # /api/v3/user (same shape; login/logout are route modules)
middleware/
  00-access-logger.js     # simple request logging (passwords redacted)
  01-security-headers.js  # CSP, nosniff, frame/referrer/policy hardening
  05-auth-rate-limit.js   # per-IP sliding-window limit on credential endpoints
  10-body.js              # JSON, urlencoded, binary, and XML body parsing
  20-openapi.js           # validator stack + api_key/petstore_auth handlers, scopes
  80-not-found.js         # negotiated 404 response
  90-errors.js            # negotiated JSON/XML error responses
plugins/
  store.js                # file-backed collections, seeding, uploads
  auth.js                 # session issue/verify/revoke, scope parsing, password migration
  passwords.js            # scrypt hashing and constant-time verification
  respond.js              # JSON/XML negotiation, serialization, user sanitization
test/
  storage.test.js         # storage, seeding, upload, and session unit tests
  api-auth.test.js        # auth, validation, OAuth page, docs, errors
  pet.test.js             # pet operations, XML, uploads
  store.test.js           # inventory and orders
  user.test.js            # user CRUD, ownership, soft delete, XML, form bodies
  end-to-end.test.js      # full flow and restart persistence
  edge-cases.test.js      # malformed bodies, optional fields, token edge cases
  handlers.test.js        # invalid input and error propagation paths
  middleware.test.js      # logger, headers, rate limiter, 404, error middleware
  respond.test.js         # JSON/XML serialization, sanitization, coercion helpers
  passwords.test.js       # scrypt hashing, params, and fail-closed verification
  security.test.js        # headers, scope enforcement, secret-free responses
  rate-limit.test.js      # 429 throttling on credential endpoints
  server.test.js          # server bootstrap smoke coverage
  store-edge.test.js      # filesystem failure and auth store edges
```

`simpleexpress` (2.3.x) auto-loads `routes/`, `middleware/`, and `plugins/` by
filename. Every `routes/` entry is a domain folder: its `index.js` is
self-mounting — `createApp(Router(), import.meta.dirname)` recursively loads the
folder's `routes/` and `middleware/` conventions onto a fresh Router, and the
module exports `{ path, router }` for the root scan to mount. Route modules
default-export `{ path, router }`, middleware modules default-export
`{ before, after, middleware }`, and plugin modules default-export the value
placed under `app.locals.plugins`. Colocated files (`*.service.js`) are never
scanned; route modules import them directly. Numbered filenames control mount
order (e.g. `/findByStatus` before `/:petId`). Parameterized endpoints
declare the param on the module's mount path (`path: '/:petId'`) and create
the module router with `Router({ mergeParams: true })`: Express consumes
mount-path params at the mount boundary, so the opt-in is what delivers them
to the handler. See the `simpleexpress-domain-architecture` agent skill
(shipped with the package — its Route Parameters section) for the full
conventions.

## Testing

```bash
npm test
npm run test:coverage
npm run lint
```

The suite uses Node's built-in test runner and temporary `DATA_DIR` directories,
so tests do not touch `./data`. It covers storage and atomic persistence,
first-start seeding and restart behavior, auth enforcement, request and response
validation, JSON/XML negotiation and form coercion, OAuth login, Swagger UI,
every pet/store/user operation, image upload, malformed input, handler error
paths, middleware behavior, and an end-to-end flow that verifies records survive
a storage restart.

`npm run test:coverage` uses c8 and fails when statements, branches, functions,
or lines fall below **90%**. It writes a text report and `coverage/lcov.info`.
`npm run lint` runs ESLint 9 (flat config, minimal recommended ruleset).
The GitHub Actions workflow in `.github/workflows/ci.yml` runs the tests on
Node.js 20, 22, and 24, runs the coverage gate and lint on Node.js 24, and
uploads the lcov report as a build artifact.

## Environment variables

| Variable                      | Default  | Purpose                                              |
| ----------------------------- | -------- | ---------------------------------------------------- |
| `PORT`                        | `3000`   | HTTP port for `npm start`                            |
| `DATA_DIR`                    | `./data` | Runtime data directory; its parent must be writable  |
| `NODE_ENV`                    | unset    | Set to `test` to suppress access logging in tests    |
| `AUTH_RATE_LIMIT_MAX`         | `50`     | Credential-endpoint attempts per IP per window       |
| `AUTH_RATE_LIMIT_WINDOW_MS`   | `900000` | Rate-limit sliding window in milliseconds            |
| `SCRYPT_N`                    | `16384`  | scrypt CPU/memory cost (power of two, floored at 4096) |
| `SCRYPT_R`                    | `8`      | scrypt block size parameter                          |
| `SCRYPT_P`                    | `1`      | scrypt parallelization parameter                     |

`SCRYPT_N`/`SCRYPT_R`/`SCRYPT_P` only affect newly created hashes; existing
records keep the parameters baked into their stored hash and verify with those.

## Breaking changes in 2.0.0

- The hello-world route, old logger plugin, and CommonJS bootstrap were removed.
- The package is now ESM-only (`"type": "module"`) and requires Node.js 20+.
- Routes, middleware, and plugins follow `simpleexpress` 2.x conventions:
  separate `routes/`, `middleware/`, and `plugins/` directories with default
  exports loaded in filename order.
- The API is now the Swagger Petstore 3 surface mounted at `/api/v3`, plus
  Swagger UI at `/docs` and `/openapi.json`.
- Runtime state is file-based under `data/` instead of in-memory hello-world
  state; `data/` is gitignored.
- Request/response validation and security are enforced by the checked-in
  `openapi.json`.

## Breaking changes — security hardening

These changes break compatibility with 2.0.0 clients:

- `GET /api/v3/user/login` is gone; login is `POST /api/v3/user/login` with
  credentials in the JSON (or XML/form) body. An optional `scope` field
  requests lower-privilege tokens.
- All `/api/v3/user` operations except registration (`POST /user`) and login
  now require a valid session. Anonymous profile reads return `401`.
- User responses no longer include the `password` field (in JSON or XML).
- Update and delete on `/user/{username}` only work for the account owner;
  every other authenticated caller gets `404 User not found`.
- `DELETE /user/{username}` is a soft delete: the account's sessions are
  revoked and the account 404s everywhere, but the record is retained on disk.
- New passwords must be at least 8 characters (`minLength` on `UserInput` /
  `UserUpdate`).
- Undocumented body fields on user create/update (including `id` and `deleted`)
  are ignored instead of persisted.
- Credential endpoints (`POST /user/login`, `POST /oauth/authorize`) return
  `429 Too Many Requests` with `Retry-After` past 50 attempts per IP per
  15 minutes.
- Pet operations now enforce per-operation scopes: reads require `read:pets`,
  writes require `write:pets` (previously every scoped operation demanded both
  scopes at once).

## Release notes — 2.0.0

- Added file-backed Petstore API with seeding, atomic writes, uploads, and
  session storage (`DATA_DIR` override).
- Added `express-openapi-validator` request, response, and security enforcement.
- Added JSON/XML negotiation and XML body parsing/coercion.
- Added token login/logout and local implicit OAuth2 login for Swagger UI.
- Added Swagger UI at `/docs` and spec serving at `/openapi.json`.
- Added full integration and end-to-end test coverage with `node --test`.
- Added c8 coverage gates requiring at least 90% statements, branches,
  functions, and lines, plus a GitHub Actions CI coverage pipeline.
