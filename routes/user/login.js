export default async function login(req, res, next) {
  try {
    const { username, password } = req.query;
    const { auth, respond } = req.app.locals.plugins;
    const user = await auth.verify(username, password);
    if (!user) {
      respond.sendError(req, res, 400, { message: 'Invalid username/password supplied' });
      return;
    }

    const session = await auth.createSession(user.username);
    res.setHeader('X-Rate-Limit', '1000');
    res.setHeader('X-Expires-After', session.expiresAt);
    respond.send(req, res, 200, session.token, 'string');
  } catch (error) {
    next(error);
  }
}
