// 404 fallback. Runs after all routes (including the mounted domain folders).
// Everything unmatched renders the HTML not-found page. The publish endpoint
// answers its own 404s as JSON before it ever gets here.

export default {
  after: true,
  middleware(req, res, next) {
    if (res.headersSent || res.writableEnded) {
      next();
      return;
    }
    res.status(404).render('errors/404', {
      message: `We could not find ${req.method} ${req.originalUrl}.`,
    });
  },
};