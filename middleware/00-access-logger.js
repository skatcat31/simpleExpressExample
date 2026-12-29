function redactSecrets(url) {
  // Never persist credentials that arrive in query strings (OWASP: sensitive
  // data must not end up in logs).
  return url.replace(/(password=)[^&]*/gi, '$1[redacted]');
}

export default {
  before: true,
  middleware(req, res, next) {
    if (process.env.NODE_ENV !== 'test') {
      console.log(`[${req.method}] ${redactSecrets(req.originalUrl)}`);
    }
    next();
  },
};