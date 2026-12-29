export default async function login(req, res, next) {
  try {
    const { auth, respond } = req.app.locals.plugins;
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }
    const { username, password, scope } = body;
    const user = await auth.verify(username, password);
    if (!user) {
      respond.sendError(req, res, 400, { message: 'Invalid username/password supplied' });
      return;
    }

    // Clients may request a lower-privilege session; unknown scopes are
    // rejected instead of silently ignored.
    const requestedScopes = auth.parseScopes(scope);
    if (requestedScopes === undefined) {
      respond.sendError(req, res, 400, { message: 'Invalid scope supplied' });
      return;
    }
    const session = await auth.createSession(user.username, requestedScopes);
    if (!session) {
      respond.sendError(req, res, 400, { message: 'Invalid scope supplied' });
      return;
    }

    res.setHeader('X-Rate-Limit', '1000');
    res.setHeader('X-Expires-After', session.expiresAt);
    respond.send(req, res, 200, session.token, 'string');
  } catch (error) {
    next(error);
  }
}