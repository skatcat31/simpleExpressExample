// Access logger. Logs method + URL only — never request bodies or form
// values. Silenced under NODE_ENV=test so test output stays readable.

export default {
  before: true,
  middleware(req, res, next) {
    if (process.env.NODE_ENV !== 'test') {
      console.log(`[${req.method}] ${req.originalUrl}`);
    }
    next();
  },
};