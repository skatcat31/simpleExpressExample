function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  return 500;
}

export default {
  after: true,
  // Express identifies error handlers by their four-argument signature.
  // eslint-disable-next-line no-unused-vars
  middleware(error, req, res, next) {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = errorStatus(error);
    const payload = {
      message: error?.message || 'Internal Server Error',
    };
    if (Array.isArray(error?.errors)) {
      payload.errors = error.errors;
    }
    const respond = req.app.locals.plugins?.respond;
    if (respond) {
      respond.sendError(req, res, status, payload);
      return;
    }
    res.status(status).json(payload);
  },
};
