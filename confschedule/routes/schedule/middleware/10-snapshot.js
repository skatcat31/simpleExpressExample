// Domain middleware: snapshot the mount params into res.locals.params so
// templates can build links from params.conferenceId without reaching into
// req.params. Never a top-level res.locals key (collision contract).

export default {
  before: true,
  middleware(req, res, next) {
    res.locals.params = { ...res.locals.params, ...req.params };
    next();
  },
};