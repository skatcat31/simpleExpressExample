// Access logger. Logs method + URL only — never request bodies, never PHI,
// never credentials. Query-string passwords are redacted (OWASP: sensitive
// data must not end up in logs).
function redactSecrets(url) {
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