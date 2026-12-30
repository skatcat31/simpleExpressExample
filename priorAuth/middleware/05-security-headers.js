// Security headers on every response (OWASP secure-header guidance).
// This is a pure JSON API: no scripts, no frames, no cross-origin reads.
// No CORS headers are emitted (same-origin example); no cookies are used,
// so there is no CSRF surface.

export default {
  before: true,
  middleware(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    next();
  },
};