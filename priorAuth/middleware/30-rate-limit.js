// In-memory sliding-window rate limiting (API Security Top 10: "Lack of
// Resources & Rate Limiting"). Two tiers:
//   - /idp/token: strict (credential-stuffing / brute-force defense)
//   - everything else: moderate global per-IP limit
// Limits are env-tunable for tests and deployments:
//   PA_RATE_TOKEN_PER_MIN (default 10), PA_RATE_GLOBAL_PER_MIN (default 300).
// 429 responses carry Retry-After and, on FHIR paths, an OperationOutcome.

import { isFhirPath } from '../lib/config.js';
import { operationOutcome } from '../lib/errors.js';

const WINDOW_MS = 60_000;

const buckets = new Map(); // key -> [timestamps]

function envLimit(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function tokenLimit() {
  return envLimit('PA_RATE_TOKEN_PER_MIN', 10);
}

function globalLimit() {
  return envLimit('PA_RATE_GLOBAL_PER_MIN', 300);
}

function prune(key, now) {
  const hits = buckets.get(key);
  if (!hits) {
    return null;
  }
  const recent = hits.filter((at) => now - at < WINDOW_MS);
  if (recent.length === 0) {
    buckets.delete(key);
    return null;
  }
  buckets.set(key, recent);
  return recent;
}

// Periodic cleanup so idle keys do not accumulate. unref() keeps the timer
// from holding the process open. Exported so tests can drive it directly.
export function pruneIdleBuckets(now = Date.now()) {
  for (const key of [...buckets.keys()]) {
    prune(key, now);
  }
}

setInterval(() => pruneIdleBuckets(), WINDOW_MS).unref();

function check(key, limit, now) {
  const hits = prune(key, now) ?? [];
  if (hits.length >= limit) {
    const retryAfter = Math.max(1, Math.ceil((hits[0] + WINDOW_MS - now) / 1000));
    return { limited: true, retryAfter };
  }
  hits.push(now);
  buckets.set(key, hits);
  return { limited: false };
}

export default {
  before: true,
  pruneIdleBuckets,
  middleware(req, res, next) {
    const now = Date.now();
    const ip = req.ip || 'unknown';

    const global = check(`global:${ip}`, globalLimit(), now);
    if (global.limited) {
      res.setHeader('Retry-After', String(global.retryAfter));
      if (isFhirPath(req.path)) {
        res
          .status(429)
          .type('application/fhir+json')
          .send(
            operationOutcome([
              {
                code: 'processing',
                diagnostics: 'Too many requests. Retry later.',
              },
            ]),
          );
      } else {
        res.status(429).json({ message: 'Too many requests' });
      }
      return;
    }

    if (req.originalUrl.startsWith('/idp/token')) {
      const token = check(`token:${ip}`, tokenLimit(), now);
      if (token.limited) {
        res.setHeader('Retry-After', String(token.retryAfter));
        res
          .status(429)
          .json({ error: 'too_many_requests', error_description: 'Retry later' });
        return;
      }
    }

    next();
  },
};