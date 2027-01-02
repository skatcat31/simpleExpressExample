# confschedule

A public conference-schedule website built with [SimpleExpress](https://www.npmjs.com/package/simpleexpress) and Express 5: server-rendered HTML with EJS, domain-first routes, file-based JSON persistence, and a minimal organizer-gated publish workflow. No database, no ORM, no frontend framework, no JavaScript in the browser — just pages.

## What it does

- **Home** lists upcoming conferences (soonest first, anchored at first start).
- **Conference pages** show name, dates, venue, description, the published program grouped by day, and the speakers in that program.
- **Schedule grids** render a day × room table per conference, filterable by day (`?day=YYYY-MM-DD`). Only *published* sessions appear in the public schedule.
- **Session submission** is a public form with inline validation. Submissions start as `submitted` (pending) and move to `published` through an organizer endpoint gated by `CONFSCHEDULE_ORGANIZER_KEY`.
- **Conflict detection**: a session cannot occupy a room-slot that overlaps an existing *published* session in the same room (same conference, same day). Back-to-back slots are fine; overlaps are rejected with a clear 4xx message — on submission (form re-render, 409) and again on publish (JSON 409, in case the slot was taken in between).
- **Speaker profiles** list their sessions at a conference, with status badges.

## Setup

Requires Node >= 20.

```bash
npm install
npm start          # http://localhost:3000
```

The store seeds itself on first start into a fresh `data/` directory (two conferences, four speakers, seven sessions — six published so the grid renders immediately, one submitted so the publish workflow has something to act on). Conference dates are anchored at first start (~6–9 weeks out), so the site always shows upcoming conferences. Delete `data/` to re-seed.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `DATA_DIR` | `data/` (next to the app) | Where the JSON store lives. Created and seeded on first start. |
| `CONFSCHEDULE_ORGANIZER_KEY` | *(unset)* | Secret for the publish endpoint, sent as the `X-Organizer-Key` header. When unset the endpoint fails closed: every publish request is rejected with 401. |

## Pages and routes

| Route | Method | Page / behavior |
| --- | --- | --- |
| `/` | GET | Home: upcoming conferences |
| `/conferences/:conferenceId` | GET | Conference detail (program + speakers) |
| `/conferences/:conferenceId/schedule` | GET | Day × room grid; `?day=` filters to one day (unknown day → 400) |
| `/conferences/:conferenceId/sessions/new` | GET | Session submission form |
| `/conferences/:conferenceId/sessions/new` | POST | Validate → conflict-check → store as `submitted` → 302 to the session page with `?flash=submitted`. Invalid input re-renders the form with inline errors (422); a conflicting slot re-renders with the conflict message (409) |
| `/conferences/:conferenceId/sessions/:sessionId` | GET | Session detail. Both statuses are viewable here (pending sessions carry a "pending review" badge), but only published sessions appear in the public schedule |
| `/conferences/:conferenceId/sessions/:sessionId/publish` | POST | Organizer workflow: publishes a submitted session. JSON in, JSON out (see below) |
| `/conferences/:conferenceId/speakers/:speakerId` | GET | Speaker profile with their sessions |
| anything else | — | HTML 404 page |

### The publish workflow

Submission is fully public; publishing is the only gated action. The organizer key is compared in constant time against the `X-Organizer-Key` header:

```bash
# No key (or wrong key) -> 401 JSON
curl -i -X POST http://localhost:3000/conferences/1/sessions/5/publish

# Correct key -> 200 JSON, session appears in the schedule
curl -i -X POST -H "X-Organizer-Key: $CONFSCHEDULE_ORGANIZER_KEY" \
  http://localhost:3000/conferences/1/sessions/5/publish
```

Answers: `200 {ok, id, status}` on success; `401` missing/wrong key; `404` unknown session or conference; `409` already published or the slot conflicts with a published session. Unexpected server errors render the generic HTML 500 page.

## Architecture

SimpleExpress domain-first layout (see the `simpleexpress-domain-architecture` skill): every domain is a vertical slice under `routes/` that self-mounts via `createApp(Router(), import.meta.dirname)` and exports `{ path, router }`.

```text
confschedule/
├── index.js                     # entry: await createApp + app.listen(PORT)
├── app.js                       # createApp(import.meta.dirname) + EJS view wiring
├── lib/errors.js                # HttpError shared by routes and the error middleware
├── middleware/                  # global, numbered: logger, security headers, body,
│                                #   80-not-found (HTML 404), 90-errors (HTML error pages)
├── plugins/
│   └── store.js                 # app-wide singleton (app.locals.plugins.store):
│                                #   file JSON under data/, atomic writes, first-run seed
├── routes/
│   ├── home/                    # GET /
│   ├── conferences/             # /conferences/:conferenceId
│   ├── schedule/                # /conferences/:conferenceId/schedule
│   │   └── schedule.service.js  # grid builder + room-slot conflict rule
│   ├── sessions/                # /conferences/:conferenceId/sessions/...
│   │   ├── sessions.schema.js   # submission-form validation (pure, unit-tested)
│   │   └── middleware/          # res.locals.params snapshot for templates
│   └── speakers/                # /conferences/:conferenceId/speakers/:speakerId
├── views/                       # EJS templates (partials/header + footer, pages, errors)
└── test/                        # helpers + cross-cutting tests; domain tests are
                                 #   colocated as *.test.js inside each domain folder
```

Decisions worth knowing:

- **Nested param routes**: the sessions, speakers, and schedule domains mount under `/conferences/:conferenceId/...`. Mount-path params are consumed at the mount boundary, so every router in the chain opts into `Router({ mergeParams: true })`, and each domain snapshots its params into `res.locals.params` (never top-level `res.locals` keys) so templates can build links from `params.conferenceId`.
- **Conflict logic lives in the schedule domain** (`routes/schedule/schedule.service.js`), not a plugin: it is domain logic for the domain that owns the room-slot model, and the skill colocates business logic as `*.service.js`. The sessions domain imports `findConflict` from it to guard both submission and publish — the only cross-domain import in the app.
- **Plugins are app-wide singletons only**: `plugins/store.js` is exposed as `app.locals.plugins.store`; route handlers reach it through `req.app.locals.plugins`, never by direct import.
- **Ids are decimal strings** (`'1'`, `'2'`, …): seeds carry explicit ids, new records come from `store.nextId()`. Everything compares ids as strings so URL params and record fields line up without type juggling.
- **Flash feedback is a redirect query param** (`?flash=submitted`) — no cookies, no sessions, no dependencies.
- **Times are naive `HH:MM` strings and dates are ISO `YYYY-MM-DD` strings**: both compare correctly with plain string comparisons, and `toMinutes()` gives exact arithmetic for the overlap rule (half-open intervals: back-to-back sessions never conflict).

## Tests

```bash
npm test              # node --test (colocated domain tests + test/ helpers)
npm run test:coverage # c8, 90% thresholds on lines/branches/functions/statements
npm run lint          # eslint (flat config)
```

Coverage includes the entry point via spawned child processes (they inherit `NODE_V8_COVERAGE` under c8). Tests cover: store operations and seeding, conflict detection (overlap, no-overlap, boundary edges, room/day/conference isolation), the submission validation rules, the publish workflow including organizer-key gating (missing, wrong, same-length-wrong, unset env → fail closed), page renders with expected HTML fragments, 404s, and validation errors.