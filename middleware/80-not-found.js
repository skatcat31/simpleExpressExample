export default {
  after: true,
  middleware(req, res, next) {
    if (res.headersSent) {
      next();
      return;
    }
    req.app.locals.plugins.respond.sendError(req, res, 404, {
      message: `Not found: ${req.method} ${req.originalUrl}`,
    });
  },
};
