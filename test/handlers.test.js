import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as petHandlers from '../routes/pet/handlers.js';
import * as storeHandlers from '../routes/store/handlers.js';
import * as userHandlers from '../routes/user/handlers.js';
import login from '../routes/user/login.js';
import logout from '../routes/user/logout.js';

const boom = new Error('boom');

function fakeResponse() {
  const calls = [];
  return {
    calls,
    status(code) {
      calls.push({ status: code });
      return this;
    },
    type(contentType) {
      calls.push({ type: contentType });
      return this;
    },
    send(body) {
      calls.push({ send: body });
      return this;
    },
    json(body) {
      calls.push({ json: body });
      return this;
    },
    end() {
      calls.push({ end: true });
      return this;
    },
    setHeader() {},
  };
}

function fakeRequest({ body, query = {}, params = {}, headers = {}, plugins = {}, session } = {}) {
  return {
    app: { locals: { plugins } },
    body,
    query,
    params,
    session,
    get(name) {
      return headers[name.toLowerCase()];
    },
  };
}

function fakeRespond() {
  const calls = [];
  return {
    calls,
    send(...args) {
      calls.push({ send: args });
    },
    sendError(...args) {
      calls.push({ sendError: args });
    },
  };
}

async function forwardedError(handler, request) {
  let error;
  await handler(request, fakeResponse(), (received) => {
    error = received;
  });
  return error;
}

const throwingStore = new Proxy(
  {},
  {
    get() {
      return async () => {
        throw boom;
      };
    },
  },
);

const throwingAuth = new Proxy(
  {},
  {
    get() {
      return async () => {
        throw boom;
      };
    },
  },
);

test('pet handlers forward storage errors to the error middleware', async () => {
  const cases = [
    [petHandlers.addPet, { body: { name: 'Rex', photoUrls: [] } }],
    [petHandlers.updatePet, { body: { id: 1, name: 'Rex', photoUrls: [] } }],
    [petHandlers.findPetsByStatus, { query: { status: 'available' } }],
    [petHandlers.findPetsByTags, { query: { tags: 'friendly' } }],
    [petHandlers.getPetById, { params: { petId: '1' } }],
    [petHandlers.updatePetWithForm, { params: { petId: '1' }, query: {} }],
    [petHandlers.deletePet, { params: { petId: '1' } }],
    [petHandlers.uploadImage, { params: { petId: '1' }, body: Buffer.from('data') }],
  ];

  for (const [handler, request] of cases) {
    const error = await forwardedError(
      handler,
      fakeRequest({ ...request, plugins: { store: throwingStore, respond: fakeRespond() } }),
    );
    assert.equal(error, boom);
  }
});

test('store handlers forward storage errors to the error middleware', async () => {
  const cases = [
    [storeHandlers.getInventory, {}],
    [storeHandlers.placeOrder, { body: { petId: 1 } }],
    [storeHandlers.getOrderById, { params: { orderId: '1' } }],
    [storeHandlers.deleteOrder, { params: { orderId: '1' } }],
  ];

  for (const [handler, request] of cases) {
    const error = await forwardedError(
      handler,
      fakeRequest({ ...request, plugins: { store: throwingStore, respond: fakeRespond() } }),
    );
    assert.equal(error, boom);
  }
});

test('user and auth handlers forward storage errors to the error middleware', async () => {
  const respond = fakeRespond();
  const cases = [
    [userHandlers.createUser, { body: { username: 'newuser', password: 'secret123' } }],
    [
      userHandlers.createUsersWithListInput,
      { session: {}, body: [{ username: 'newuser', password: 'password123' }] },
    ],
    [userHandlers.getUserByName, { session: {}, params: { username: 'newuser' } }],
    [userHandlers.updateUser, { session: {}, params: { username: 'newuser' }, body: { firstName: 'New' } }],
    [userHandlers.deleteUser, { session: {}, params: { username: 'newuser' } }],
    [login, { body: { username: 'newuser', password: 'secret' } }],
    [logout, { headers: { authorization: 'Bearer token' } }],
  ];

  for (const [handler, request] of cases) {
    const error = await forwardedError(
      handler,
      fakeRequest({
        ...request,
        plugins: { store: throwingStore, auth: throwingAuth, respond },
      }),
    );
    assert.equal(error, boom);
  }
  assert.deepEqual(respond.calls, []);
});

test('createUser rejects invalid bodies and usernames', async () => {
  const respond = fakeRespond();
  const plugins = { store: throwingStore, respond };
  const bodies = [null, 'text', [], Buffer.from('body')];
  for (const body of bodies) {
    const res = fakeResponse();
    await userHandlers.createUser(fakeRequest({ body, plugins }), res, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[2], 400);
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid input' });
  }

  const usernames = [123, '', '.', '..', 'a/b', 'a\\b', 'a\\0b'];
  for (const username of usernames) {
    respond.calls.length = 0;
    const res = fakeResponse();
    await userHandlers.createUser(fakeRequest({ body: { username }, plugins }), res, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[2], 400);
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid username supplied' });
  }
});

test('createUsersWithListInput rejects invalid lists and duplicate names', async () => {
  const respond = fakeRespond();
  const plugins = {
    store: { has: async () => false },
    respond,
  };

  for (const body of [null, {}, [], 'list']) {
    const res = fakeResponse();
    await userHandlers.createUsersWithListInput(
      fakeRequest({ session: {}, body, plugins }),
      res,
      () => {
        assert.fail('next should not be called');
      },
    );
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid input' });
  }

  for (const body of [
    [null],
    [{}],
    [{ username: 'weak', password: 'short' }],
    [{ username: 'dup', password: 'password123' }, { username: 'dup', password: 'password123' }],
  ]) {
    respond.calls.length = 0;
    const res = fakeResponse();
    await userHandlers.createUsersWithListInput(
      fakeRequest({ session: {}, body, plugins }),
      res,
      () => {
        assert.fail('next should not be called');
      },
    );
    assert.deepEqual(respond.calls.at(-1).sendError[2], 400);
  }
});

test('user handlers require a session and 404 cross-user access', async () => {
  const respond = fakeRespond();
  const plugins = { store: { has: async () => false }, respond };

  // Bulk creation without a session is rejected before touching storage.
  const res = fakeResponse();
  await userHandlers.createUsersWithListInput(
    fakeRequest({ body: [{ username: 'x', password: 'password123' }], plugins }),
    res,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError[2], 401);

  // Other accounts resolve to the same 404 as missing accounts.
  const existing = { id: 1, username: 'owner' };
  const ownedPlugins = { store: { get: async () => existing }, respond };
  const intruder = { username: 'intruder' };

  respond.calls.length = 0;
  const putRes = fakeResponse();
  await userHandlers.updateUser(
    fakeRequest({ session: intruder, params: { username: 'owner' }, body: { firstName: 'X' }, plugins: ownedPlugins }),
    putRes,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError[2], 404);
  assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'User not found' });

  respond.calls.length = 0;
  const deleteRes = fakeResponse();
  await userHandlers.deleteUser(
    fakeRequest({ session: intruder, params: { username: 'owner' }, plugins: ownedPlugins }),
    deleteRes,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError[2], 404);
  assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'User not found' });

  // Deleted accounts 404 everywhere, even for their (former) owner.
  const deleted = { ...existing, deleted: true, deletedAt: new Date().toISOString() };
  const gonePlugins = { store: { get: async () => deleted }, respond };
  respond.calls.length = 0;
  const goneRes = fakeResponse();
  await userHandlers.getUserByName(
    fakeRequest({ session: { username: 'owner' }, params: { username: 'owner' }, plugins: gonePlugins }),
    goneRes,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError[2], 404);
  assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'User not found' });
});

test('deleteUser soft-deletes the record and revokes its sessions', async () => {
  const respond = fakeRespond();
  const existing = { id: 1, username: 'owner', password: 'scrypt$16384$8$1$aa$bb' };
  let saved;
  let revokedFor;
  const plugins = {
    store: {
      get: async () => existing,
      put: async (collection, key, record) => {
        saved = { collection, key, record };
      },
    },
    auth: {
      revokeUser: async (username) => {
        revokedFor = username;
        return 1;
      },
    },
    respond,
  };

  const res = fakeResponse();
  await userHandlers.deleteUser(
    fakeRequest({ session: { username: 'owner' }, params: { username: 'owner' }, plugins }),
    res,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.equal(saved.collection, 'users');
  assert.equal(saved.key, 'owner');
  assert.equal(saved.record.deleted, true);
  assert.ok(Date.parse(saved.record.deletedAt));
  assert.equal(revokedFor, 'owner');
  assert.deepEqual(res.calls.at(-1), { end: true });
});

test('login validates credentials and requested scopes', async () => {
  const respond = fakeRespond();
  const sessions = [];
  const plugins = {
    auth: {
      verify: async (username, password) =>
        username === 'user1' && password === 'password' ? { username } : undefined,
      parseScopes: (value) => {
        if (value === undefined || value === null) {
          return null;
        }
        return value === 'read:pets' ? ['read:pets'] : undefined;
      },
      createSession: async (username, requestedScopes) => {
        sessions.push({ username, requestedScopes });
        return {
          token: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        };
      },
    },
    respond,
  };

  const success = fakeResponse();
  await login(fakeRequest({ body: { username: 'user1', password: 'password' }, plugins }), success, () => {
    assert.fail('next should not be called');
  });
  assert.deepEqual(sessions.at(-1), { username: 'user1', requestedScopes: null });
  assert.deepEqual(respond.calls.at(-1).send.slice(2), [200, 'a'.repeat(64), 'string']);

  const scoped = fakeResponse();
  await login(
    fakeRequest({ body: { username: 'user1', password: 'password', scope: 'read:pets' }, plugins }),
    scoped,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(sessions.at(-1), { username: 'user1', requestedScopes: ['read:pets'] });

  respond.calls.length = 0;
  const unknownScope = fakeResponse();
  await login(
    fakeRequest({ body: { username: 'user1', password: 'password', scope: 'admin:everything' }, plugins }),
    unknownScope,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError.slice(2), [400, { message: 'Invalid scope supplied' }]);

  respond.calls.length = 0;
  const badCredentials = fakeResponse();
  await login(
    fakeRequest({ body: { username: 'user1', password: 'wrong' }, plugins }),
    badCredentials,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError.slice(2), [
    400,
    { message: 'Invalid username/password supplied' },
  ]);

  respond.calls.length = 0;
  const badBody = fakeResponse();
  await login(fakeRequest({ body: 'not-an-object', plugins }), badBody, () => {
    assert.fail('next should not be called');
  });
  assert.deepEqual(respond.calls.at(-1).sendError.slice(2), [400, { message: 'Invalid input' }]);
});

test('placeOrder rejects non-object and non-record bodies', async () => {
  const respond = fakeRespond();
  const plugins = { store: throwingStore, respond };
  for (const body of [null, 'text', [], Buffer.from('body')]) {
    const res = fakeResponse();
    await storeHandlers.placeOrder(fakeRequest({ body, plugins }), res, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid input' });
  }
});

test('updateUser rejects invalid bodies and usernames', async () => {
  const respond = fakeRespond();
  const existing = { id: 1, username: 'existing' };

  const invalidBodyPlugins = {
    store: { get: async () => existing },
    respond,
  };
  const res = fakeResponse();
  await userHandlers.updateUser(
    fakeRequest({
      session: { username: 'existing' },
      params: { username: 'existing' },
      body: [],
      plugins: invalidBodyPlugins,
    }),
    res,
    () => {
      assert.fail('next should not be called');
    },
  );
  assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid input' });

  for (const username of ['bad/name', 'bad\\name', 'bad\\0name', '.', '..']) {
    respond.calls.length = 0;
    await userHandlers.updateUser(
      fakeRequest({ session: {}, params: { username }, plugins: { store: throwingStore, respond } }),
      fakeResponse(),
      () => {
        assert.fail('next should not be called');
      },
    );
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid username supplied' });
  }
});

test('get and delete user handlers reject invalid usernames before touching storage', async () => {
  const respond = fakeRespond();
  const plugins = { store: throwingStore, respond };

  for (const username of ['', '.', '..', 'bad/name', 'bad\\name', 'bad\\0name']) {
    const getRes = fakeResponse();
    await userHandlers.getUserByName(
      fakeRequest({ session: {}, params: { username }, plugins }),
      getRes,
      () => {
        assert.fail('next should not be called');
      },
    );
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid username supplied' });

    const deleteRes = fakeResponse();
    await userHandlers.deleteUser(
      fakeRequest({ session: {}, params: { username }, plugins }),
      deleteRes,
      () => {
        assert.fail('next should not be called');
      },
    );
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid username supplied' });
  }
});
