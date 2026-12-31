import { hashPassword } from '../../plugins/passwords.js';
import { sanitizeUser } from '../../plugins/respond.js';

const MIN_PASSWORD_LENGTH = 8;
// Fields a client may set when creating an account. Everything else (id,
// deleted markers, unknown keys) is stripped: no mass assignment.
const USER_CREATE_FIELDS = ['firstName', 'lastName', 'email', 'phone', 'userStatus'];
// Fields a client may change on their own account. The username is immutable
// and the id is server-assigned.
const USER_UPDATE_FIELDS = ['firstName', 'lastName', 'email', 'phone', 'userStatus'];

function validUsername(username) {
  return (
    typeof username === 'string' &&
    username.length > 0 &&
    username !== '.' &&
    username !== '..' &&
    !username.includes('/') &&
    !username.includes('\\') &&
    !username.includes('\0')
  );
}

function validUserBody(body) {
  return body !== null && typeof body === 'object' && !Array.isArray(body) && !Buffer.isBuffer(body);
}

function validPassword(password) {
  return typeof password === 'string' && password.length >= MIN_PASSWORD_LENGTH;
}

function pickFields(source, fields) {
  const picked = {};
  for (const field of fields) {
    if (source[field] !== undefined) {
      picked[field] = source[field];
    }
  }
  return picked;
}

function notFound(respond, req, res) {
  // Same response for missing, deleted, and other-user accounts so the API
  // never confirms whether a username exists or who owns it.
  respond.sendError(req, res, 404, { message: 'User not found' });
}

function unauthorized(respond, req, res) {
  respond.sendError(req, res, 401, { message: 'Invalid or missing bearer token' });
}

export async function createUser(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    if (!validUserBody(req.body)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }
    const input = req.body;
    if (!validUsername(input.username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    if (!validPassword(input.password)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }
    if (await store.has('users', input.username)) {
      respond.sendError(req, res, 400, { message: 'User already exists' });
      return;
    }

    const user = {
      username: input.username,
      id: await store.nextId('users'),
      password: await hashPassword(input.password),
      ...pickFields(input, USER_CREATE_FIELDS),
    };

    await store.put('users', user.username, user);
    respond.send(req, res, 200, sanitizeUser(user), 'User');
  } catch (error) {
    next(error);
  }
}

export async function createUsersWithListInput(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    // Bulk account creation requires an authenticated session.
    if (!req.session) {
      unauthorized(respond, req, res);
      return;
    }
    const list = req.body;
    if (!Array.isArray(list) || list.length === 0) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }

    const seen = new Set();
    for (const item of list) {
      if (!validUserBody(item) || !validUsername(item.username) || !validPassword(item.password)) {
        respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
        return;
      }
      if (seen.has(item.username) || (await store.has('users', item.username))) {
        respond.sendError(req, res, 400, { message: `User ${item.username} already exists` });
        return;
      }
      seen.add(item.username);
    }

    let nextId = await store.nextId('users');
    const created = [];
    for (const item of list) {
      const user = {
        username: item.username,
        id: nextId,
        password: await hashPassword(item.password),
        ...pickFields(item, USER_CREATE_FIELDS),
      };
      nextId += 1;
      await store.put('users', user.username, user);
      created.push(user);
    }
    respond.send(req, res, 200, sanitizeUser(created[0]), 'User');
  } catch (error) {
    next(error);
  }
}

export async function getUserByName(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    if (!req.session) {
      unauthorized(respond, req, res);
      return;
    }
    const username = req.params.username;
    if (!validUsername(username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    const user = await store.get('users', username);
    if (!user || user.deleted) {
      notFound(respond, req, res);
      return;
    }
    respond.send(req, res, 200, sanitizeUser(user), 'User');
  } catch (error) {
    next(error);
  }
}

export async function updateUser(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    if (!req.session) {
      unauthorized(respond, req, res);
      return;
    }
    const username = req.params.username;
    if (!validUsername(username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    const existing = await store.get('users', username);
    if (!existing || existing.deleted) {
      notFound(respond, req, res);
      return;
    }
    // Accounts are only modifiable by the user who owns them; there is no
    // admin role. Other usernames resolve to 404.
    if (req.session.username !== username) {
      notFound(respond, req, res);
      return;
    }
    if (!validUserBody(req.body)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }

    const update = pickFields(req.body, USER_UPDATE_FIELDS);
    if (req.body.password !== undefined) {
      if (!validPassword(req.body.password)) {
        respond.sendError(req, res, 400, { message: 'Invalid input' });
        return;
      }
      update.password = await hashPassword(req.body.password);
    }

    const updated = { ...existing, ...update, username };
    await store.put('users', username, updated);
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}

export async function deleteUser(req, res, next) {
  try {
    const { store, auth, respond } = req.app.locals.plugins;
    if (!req.session) {
      unauthorized(respond, req, res);
      return;
    }
    const username = req.params.username;
    if (!validUsername(username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    const existing = await store.get('users', username);
    if (!existing || existing.deleted) {
      notFound(respond, req, res);
      return;
    }
    if (req.session.username !== username) {
      notFound(respond, req, res);
      return;
    }

    // Soft delete: mark the account, keep the record, and kill its sessions.
    // Deleted accounts resolve to 404 everywhere and can never log in again.
    existing.deleted = true;
    existing.deletedAt = new Date().toISOString();
    await store.put('users', username, existing);
    await auth.revokeUser(username);
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}
// Login and logout (colocated here from the former routes/user/login.js and
// logout.js handler modules; the route modules in routes/ wire them up).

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

export async function login(req, res, next) {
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

export async function logout(req, res, next) {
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
