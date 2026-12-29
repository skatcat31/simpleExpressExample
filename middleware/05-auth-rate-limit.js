// Sliding-window rate limit for credential endpoints (OWASP ASVS v2.2.1:
// throttle brute-force attempts). Only actual credential submissions count —
// rendering the OAuth login form (GET) is free. In-memory and per-process,
// which is enough for this single-process file-backed demo; put a gateway in
// front for multi-instance deployments.
const PROTECTED_PATHS = new Set(['/api/v3/user/login', '/api/v3/oauth/authorize']);

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 50;

function positiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const windowMs = positiveIntEnv('AUTH_RATE_LIMIT_WINDOW_MS', DEFAULT_WINDOW_MS);
const maxAttempts = positiveIntEnv('AUTH_RATE_LIMIT_MAX', DEFAULT_MAX_ATTEMPTS);

const attemptsByKey = new Map();

export default {
  before: true,
  middleware(req, res, next) {
    if (req.method !== 'POST' || !PROTECTED_PATHS.has(req.path)) {
      next();
      return;
    }
    const now = Date.now();
    const key = req.ip || 'unknown';
    const stamps = (attemptsByKey.get(key) ?? []).filter((time) => now - time < windowMs);
    if (stamps.length >= maxAttempts) {
      attemptsByKey.set(key, stamps);
      const retryAfterSec = Math.ceil((stamps[0] + windowMs - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(1, retryAfterSec)));
      const error = new Error('Too many authentication attempts; please try again later.');
      error.status = 429;
      next(error);
      return;
    }
    stamps.push(now);
    attemptsByKey.set(key, stamps);
    next();
  },
};