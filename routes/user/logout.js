function sessionToken(req) {
  const apiKey = req.get('api_key');
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    return apiKey;
  }
  const header = req.get('authorization');
  if (typeof header === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (match) {
      return match[1];
    }
  }
  return undefined;
}

export default async function logout(req, res, next) {
  try {
    const token = sessionToken(req);
    if (token) {
      await req.app.locals.plugins.auth.revoke(token);
    }
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}
