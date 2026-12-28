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

function fakeRequest({ body, query = {}, params = {}, headers = {}, plugins = {} } = {}) {
  return {
    app: { locals: { plugins } },
    body,
    query,
    params,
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
    [userHandlers.createUser, { body: { username: 'newuser' } }],
    [userHandlers.createUsersWithListInput, { body: [{ username: 'newuser' }] }],
    [userHandlers.getUserByName, { params: { username: 'newuser' } }],
    [userHandlers.updateUser, { params: { username: 'newuser' }, body: { firstName: 'New' } }],
    [userHandlers.deleteUser, { params: { username: 'newuser' } }],
    [login, { query: { username: 'newuser', password: 'secret' } }],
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
    await userHandlers.createUsersWithListInput(fakeRequest({ body, plugins }), res, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid input' });
  }

  for (const body of [[null], [{}], [{ username: 'dup' }, { username: 'dup' }]]) {
    respond.calls.length = 0;
    const res = fakeResponse();
    await userHandlers.createUsersWithListInput(fakeRequest({ body, plugins }), res, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[2], 400);
  }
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
      fakeRequest({ params: { username }, plugins: { store: throwingStore, respond } }),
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
    await userHandlers.getUserByName(fakeRequest({ params: { username }, plugins }), getRes, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid username supplied' });

    const deleteRes = fakeResponse();
    await userHandlers.deleteUser(fakeRequest({ params: { username }, plugins }), deleteRes, () => {
      assert.fail('next should not be called');
    });
    assert.deepEqual(respond.calls.at(-1).sendError[3], { message: 'Invalid username supplied' });
  }
});
