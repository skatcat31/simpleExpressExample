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

export async function createUser(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    if (!validUserBody(req.body)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }
    const user = { ...req.body };
    if (!validUsername(user.username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    if (await store.has('users', user.username)) {
      respond.sendError(req, res, 400, { message: 'User already exists' });
      return;
    }
    if (user.id === undefined) {
      user.id = await store.nextId('users');
    }

    await store.put('users', user.username, user);
    respond.send(req, res, 200, user, 'User');
  } catch (error) {
    next(error);
  }
}

export async function createUsersWithListInput(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const list = req.body;
    if (!Array.isArray(list) || list.length === 0) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }

    const seen = new Set();
    for (const item of list) {
      if (!validUserBody(item) || !validUsername(item.username)) {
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
      const user = { ...item };
      if (user.id === undefined) {
        user.id = nextId;
        nextId += 1;
      }
      await store.put('users', user.username, user);
      created.push(user);
    }
    respond.send(req, res, 200, created[0], 'User');
  } catch (error) {
    next(error);
  }
}

export async function getUserByName(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const username = req.params.username;
    if (!validUsername(username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    const user = await store.get('users', username);
    if (!user) {
      respond.sendError(req, res, 404, { message: 'User not found' });
      return;
    }
    respond.send(req, res, 200, user, 'User');
  } catch (error) {
    next(error);
  }
}

export async function updateUser(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const username = req.params.username;
    if (!validUsername(username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    const existing = await store.get('users', username);
    if (!existing) {
      respond.sendError(req, res, 404, { message: 'User not found' });
      return;
    }
    if (!validUserBody(req.body)) {
      respond.sendError(req, res, 400, { message: 'Invalid input' });
      return;
    }

    const updated = { ...existing, ...req.body, username };
    await store.put('users', username, updated);
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}

export async function deleteUser(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const username = req.params.username;
    if (!validUsername(username)) {
      respond.sendError(req, res, 400, { message: 'Invalid username supplied' });
      return;
    }
    const deleted = await store.delete('users', username);
    if (!deleted) {
      respond.sendError(req, res, 404, { message: 'User not found' });
      return;
    }
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}
