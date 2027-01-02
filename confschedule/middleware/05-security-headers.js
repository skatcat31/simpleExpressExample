// Security headers on every response. This site renders EJS pages with
// inline CSS and no JavaScript at all, so the CSP allows inline styles but
// no scripts; frames are refused. Same-origin example: no CORS headers are
// emitted and no cookies are used.

export default {
  before: true,
  middleware(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    next();
  },
};