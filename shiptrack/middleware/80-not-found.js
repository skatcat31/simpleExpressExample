// 404 fallback, after all routes (including the mounted domain folders).
// Always the standard error body shape — the API is JSON-only even for
// unknown HTML paths (the /t surface only registers the routes it owns).

export default {
  after: true,
  middleware(req, res, next) {
    if (res.headersSent || res.writableEnded) {
      next();
      return;
    }
    res.status(404).json({
      error: {
        code: 'not_found',
        message: `Not found: ${req.method} ${req.originalUrl}`,
      },
    });
  },
};