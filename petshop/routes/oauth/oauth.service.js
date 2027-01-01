// OAuth domain logic: the implicit-grant authorize flow (GET renders the
// login form, POST verifies credentials and redirects with the token in the
// fragment). Colocated per the simpleexpress domain-architecture skill —
// simpleexpress never scans this file; routes/10-authorize.js imports it.

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function readParams(source) {
  const fields = ['response_type', 'client_id', 'redirect_uri', 'state', 'scope'];
  const params = {};
  for (const field of fields) {
    const value = source?.[field];
    params[field] = typeof value === 'string' ? value : undefined;
  }
  return params;
}

function redirectTarget(redirectUri, req) {
  if (typeof redirectUri !== 'string' || redirectUri.length === 0) {
    return undefined;
  }
  try {
    const base = `${req.protocol}://${req.get('host')}`;
    const target = new URL(redirectUri, base);
    if (target.origin !== base) {
      return undefined;
    }
    return target;
  } catch {
    return undefined;
  }
}

function renderForm(params, { username = '', error = '' } = {}) {
  const hidden = ['response_type', 'client_id', 'redirect_uri', 'state', 'scope']
    .filter((field) => params[field] !== undefined)
    .map(
      (field) =>
        `<input type="hidden" name="${field}" value="${escapeHtml(params[field])}">`,
    )
    .join('\n      ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Petstore Login</title>
    <style>
      body { font-family: system-ui, sans-serif; max-width: 24rem; margin: 4rem auto; padding: 0 1rem; }
      label { display: block; margin-top: 1rem; }
      input[type="text"], input[type="password"] { width: 100%; padding: 0.4rem; box-sizing: border-box; }
      button { margin-top: 1.5rem; padding: 0.5rem 1rem; }
      .error { color: #b00020; margin-top: 1rem; }
    </style>
  </head>
  <body>
    <h1>Petstore Login</h1>
    <p>Sign in to authorize the Petstore Swagger UI (demo accounts: user1 / password or theUser / 12345).</p>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
    <form method="post" action="/api/v3/oauth/authorize">
      ${hidden}
      <label for="username">Username</label>
      <input id="username" name="username" type="text" value="${escapeHtml(username)}" required>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required>
      <button type="submit">Authorize</button>
    </form>
  </body>
</html>`;
}

export function authorizeGet(req, res) {
  const params = readParams(req.query);
  if (params.response_type !== 'token') {
    res.status(400).type('text/plain').send('Unsupported response_type; expected token');
    return;
  }
  if (!redirectTarget(params.redirect_uri, req)) {
    res.status(400).type('text/plain').send('Invalid redirect_uri');
    return;
  }
  res.status(200).type('text/html').send(renderForm(params));
}

export async function authorizePost(req, res, next) {
  try {
    const params = readParams(req.body);
    if (params.response_type !== 'token') {
      res.status(400).type('text/plain').send('Unsupported response_type; expected token');
      return;
    }
    const target = redirectTarget(params.redirect_uri, req);
    if (!target) {
      res.status(400).type('text/plain').send('Invalid redirect_uri');
      return;
    }

    const username = typeof req.body.username === 'string' ? req.body.username : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const { auth } = req.app.locals.plugins;

    // Honor (and validate) the requested scope so clients can obtain a
    // lower-privilege token; unknown scopes are rejected.
    const requestedScopes = auth.parseScopes(params.scope);
    if (requestedScopes === undefined) {
      res.status(400).type('text/plain').send('Invalid scope');
      return;
    }

    const user = await auth.verify(username, password);
    if (!user) {
      res.status(401).type('text/html').send(renderForm(params, { username, error: 'Invalid username/password supplied' }));
      return;
    }

    const session = await auth.createSession(user.username, requestedScopes);
    if (!session) {
      res.status(400).type('text/plain').send('Invalid scope');
      return;
    }
    const expiresIn = Math.floor(
      (Date.parse(session.expiresAt) - Date.parse(session.createdAt)) / 1000,
    );
    const fragment = new URLSearchParams();
    fragment.set('access_token', session.token);
    fragment.set('token_type', 'Bearer');
    fragment.set('expires_in', String(expiresIn));
    if (params.state) fragment.set('state', params.state);
    if (params.scope) fragment.set('scope', params.scope);
    target.hash = fragment.toString();
    res.redirect(302, target.toString());
  } catch (error) {
    next(error);
  }
}