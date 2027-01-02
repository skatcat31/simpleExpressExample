# shiptrack

A parcel-tracking JSON API with a minimal HTML surface, built with
[SimpleExpress](https://github.com/skatcat31/simpleexpress) and Express 5.
Create parcels, append carrier scans through a status state machine, look
parcels up publicly (JSON or a small HTML page), and subscribe webhooks that
receive every status change with retry and a delivery log.

Persistence is a file-based JSON store (one file per record under
`DATA_DIR/`); there is no database and no ORM. Everything else is Node
builtins plus `express`, `simpleexpress`, and `ejs` for the two HTML views.

## Requirements

- Node.js >= 20 (CI runs 20, 22, and 24)

## Setup

```bash
npm install
npm start          # boots on http://localhost:3000
```

## Environment variables

| Variable                       | Default   | Purpose                                                        |
| ------------------------------ | --------- | -------------------------------------------------------------- |
| `PORT`                         | `3000`    | Listen port                                                     |
| `DATA_DIR`                     | `./data`  | Where the JSON store writes its collection directories          |
| `SHIPTRACK_API_KEY`            | *(unset)* | Bearer key for the authenticated management surface             |
| `SHIPTRACK_WEBHOOK_BACKOFF_MS` | `250`     | Base backoff for webhook retries (exponential, capped at 30s)   |
| `SHIPTRACK_WEBHOOK_TIMEOUT_MS` | `5000`    | Per-attempt fetch timeout for webhook delivery                  |

`SHIPTRACK_API_KEY` is optional but strongly recommended: without it the
server warns at startup and **every management request is rejected** (401) —
only public tracking keeps working.

## Authentication

Two surfaces:

- **Public** — `GET /parcels/:trackingNumber` (JSON) and the `/t` HTML pages.
- **Authenticated** — everything else. Send `Authorization: Bearer <key>`
  where `<key>` is the `SHIPTRACK_API_KEY` the server was started with.
  The 401 response is identical whether the header is missing, malformed,
  or wrong, and the comparison is timing-safe.

## Endpoints

| Method   | Path                             | Auth    | Description                                  |
| -------- | -------------------------------- | ------- | -------------------------------------------- |
| `POST`   | `/parcels`                       | yes     | Create a parcel; returns `ST-` + 10 hex chars |
| `GET`    | `/parcels/:trackingNumber`       | no      | Public lookup: parcel + full timeline         |
| `POST`   | `/events`                        | yes     | Append a carrier scan (advances the state machine) |
| `POST`   | `/webhooks/subscriptions`        | yes     | Subscribe a URL to status changes             |
| `GET`    | `/webhooks/subscriptions`        | yes     | List subscriptions                            |
| `DELETE` | `/webhooks/subscriptions/:id`    | yes     | Cancel a subscription (idempotent)            |
| `GET`    | `/webhooks/deliveries`           | yes     | Delivery log: one record per attempt          |
| `GET`    | `/t`                             | no      | HTML tracking form                            |
| `GET`    | `/t/:trackingNumber`             | no      | HTML tracking result                          |

Errors always leave as `{ "error": { "code", "message" } }` — unexpected
5xx detail is logged server-side only.

## Status state machine

```
label_created -> in_transit -> out_for_delivery -> delivered
                    |                |
                    v                v
              failed_attempt <-------+
                    |
                    v
                 returned
```

- Event codes: `label_created`, `in_transit`, `out_for_delivery`,
  `failed_attempt`, `delivered`, `returned`.
- `delivered` and `returned` are terminal; illegal transitions answer
  `409 invalid_transition`.

## Webhooks

Subscriptions may filter by event `events` and/or `statuses` (defaults:
everything). Delivery is fire-and-forget from the request's perspective:
the API responds immediately, then a bounded-concurrency queue delivers in
the background with up to 3 attempts per subscription, exponential backoff
capped at 30s, and a per-attempt log entry (`GET /webhooks/deliveries`).
Each payload looks like:

```json
{
  "subscriptionId": "…",
  "event": "in_transit",
  "status": "in_transit",
  "parcel": { "id": "…", "trackingNumber": "ST-…" },
  "timestamp": "2026-01-01T00:00:00.000Z"
}
```

## Example session

```bash
BASE=http://localhost:3000
KEY=change-me

# Create a parcel
curl -s -X POST $BASE/parcels \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"recipient": "Grace Hopper"}'
# -> { "parcel": { "id": "…", "trackingNumber": "ST-1A2B3C4D5E", "status": "label_created", … } }

# Subscribe a webhook (optional but instructive)
curl -s -X POST $BASE/webhooks/subscriptions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"url": "http://localhost:9999/hook"}'

# Append scans through to delivered
TN=ST-1A2B3C4D5E
for CODE in in_transit out_for_delivery delivered; do
  curl -s -X POST $BASE/events \
    -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
    -d "{\"trackingNumber\": \"$TN\", \"code\": \"$CODE\", \"location\": \"Charleston\"}" > /dev/null
done

# Public JSON lookup
curl -s $BASE/parcels/$TN

# HTML lookup (browser, or:)
curl -s $BASE/t/$TN

# Delivery log
curl -s $BASE/webhooks/deliveries -H "Authorization: Bearer $KEY"
```

## Project layout

Domain-first SimpleExpress organization — each business domain is a folder
under `routes/` colocating its routes, service, schema, and tests; global
concerns live in numbered `middleware/` files; the file store is a plugin:

```
shiptrack/
├── index.js                  # entrypoint: listen, graceful shutdown
├── app.js                    # createApp + view engine
├── errors.js                 # HttpError(status, code, message)
├── helpers.js                # shared test bootstrap
├── plugins/store.js          # file-based JSON store (atomic writes)
├── middleware/               # 10-api-key, 20-body, 80-not-found, 90-errors
├── views/                    # EJS templates for /t
└── routes/
    ├── parcels/              # create + public lookup
    ├── events/               # state machine + scan appending
    ├── webhooks/             # subscriptions, delivery queue, delivery log
    └── track/                # HTML surface mounted at /t
```

## Tests

```bash
npm test              # node --test (integration + unit)
npm run test:coverage # c8 with a 90% global threshold
npm run lint          # eslint
```

The suite covers the full lifecycle end to end (including `server.test.js`,
which spawns the real entrypoint), error handling, webhook retry/timeout
behavior, HTML escaping (XSS), and the store's failure paths.