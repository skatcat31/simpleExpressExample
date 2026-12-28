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
- Atomic file writes (write to a temp file, then rename), with no database.
- Access logging in normal runs; suppressed when `NODE_ENV=test`.

## Authentication walkthrough

Most pet operations use the `petstore_auth` bearer security scheme. Obtain a
token from `/api/v3/user/login` with one of the demo accounts:

```bash
TOKEN=$(curl -s \
  'http://localhost:3000/api/v3/user/login?username=user1&password=password' \
  | tr -d '"')
echo "$TOKEN"
```

The login response is a bare JSON string token. It also includes:

- `X-Rate-Limit: 1000`
- `X-Expires-After`: the session expiry timestamp

Send the token as `Authorization: Bearer $TOKEN`, or as the `api_key` header
where the spec requires `api_key` (for example `/store/inventory`). Both header
styles are also accepted on `GET /pet/{petId}`, matching the spec's alternative
security requirement. Sessions expire after one hour; logging out revokes the
session file.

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
`authorizationUrl` rewritten to `/api/v3/oauth/authorize`; the checked-in file
itself stays verbatim for validation.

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
curl -s -X POST http://localhost:3000/api/v3/user \
  -H 'Content-Type: application/json' \
  -d '{
    "username": "newuser",
    "firstName": "New",
    "lastName": "User",
    "email": "new@example.com",
    "password": "secret",
    "phone": "555-0101",
    "userStatus": 1
  }'

curl -s http://localhost:3000/api/v3/user/newuser

curl -s -X PUT http://localhost:3000/api/v3/user/newuser \
  -H 'Content-Type: application/json' \
  -d '{ "firstName": "Updated", "password": "newpass" }'

curl -s -X DELETE http://localhost:3000/api/v3/user/newuser

curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:3000/api/v3/user/logout
```

Per the Petstore spec, `/store/inventory` requires the `api_key` header. Store
order endpoints and user CRUD/login/logout endpoints are public; pet endpoints
require bearer auth, except `GET /pet/{petId}`, which also accepts `api_key`.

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
openapi.json              # upstream Petstore OpenAPI document (verbatim)
plan.md                   # implementation milestone plan
.c8rc.json                # coverage reports and 90% minimum gates
.github/workflows/ci.yml  # test matrix and coverage pipeline
routes/
  docs/index.js           # /docs Swagger UI and /openapi.json copy
  oauth/index.js          # local implicit-grant login page
  pet/                    # /api/v3/pet handlers and router
  store/                  # /api/v3/store handlers and router
  user/                   # /api/v3/user handlers, login/logout, router
middleware/
  00-access-logger.js     # simple request logging example
  10-body.js              # JSON, urlencoded, binary, and XML body parsing
  20-openapi.js           # validator stack + api_key/petstore_auth handlers
  80-not-found.js         # negotiated 404 response
  90-errors.js            # negotiated JSON/XML error responses
plugins/
  store.js                # file-backed collections, seeding, uploads
  auth.js                 # session token issue, verification, revocation
  respond.js              # JSON/XML negotiation and serialization
test/
  storage.test.js         # storage, seeding, upload, and session unit tests
  api-auth.test.js        # auth, validation, OAuth page, docs, errors
  pet.test.js             # pet operations, XML, uploads
  store.test.js           # inventory and orders
  user.test.js            # user CRUD, XML, form bodies, login
  end-to-end.test.js      # full flow and restart persistence
  edge-cases.test.js      # malformed bodies, optional fields, token edge cases
  handlers.test.js        # invalid input and error propagation paths
  middleware.test.js      # logger, 404, and error middleware behavior
  respond.test.js         # JSON/XML serialization and coercion helpers
  server.test.js          # server bootstrap smoke coverage
  store-edge.test.js      # filesystem failure and auth store edges
```

`simpleexpress` auto-loads `routes/`, `middleware/`, and `plugins/` by filename,
so route modules default-export `{ path, router }`, middleware modules default-export
`{ before, after, middleware }`, and plugin modules default-export the value
placed under `app.locals.plugins`.

## Testing

```bash
npm test
npm run test:coverage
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
The GitHub Actions workflow in `.github/workflows/ci.yml` runs the tests on
Node.js 20, 22, and 24, runs the coverage gate on Node.js 24, and uploads the
lcov report as a build artifact.

## Environment variables

| Variable   | Default  | Purpose                                                       |
| ---------- | -------- | ------------------------------------------------------------- |
| `PORT`     | `3000`   | HTTP port for `npm start`                                     |
| `DATA_DIR` | `./data` | Runtime data directory; its parent must be writable           |
| `NODE_ENV` | unset    | Set to `test` to suppress access logging in tests             |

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
