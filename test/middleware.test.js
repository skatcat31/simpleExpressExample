import assert from 'node:assert/strict';
import { test } from 'node:test';

import accessLogger from '../middleware/00-access-logger.js';
import notFound from '../middleware/80-not-found.js';
import errorMiddleware from '../middleware/90-errors.js';

test('access logger logs requests outside NODE_ENV=test', () => {
  const previousEnv = process.env.NODE_ENV;
  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));

  try {
    process.env.NODE_ENV = 'development';
    let called = false;
    accessLogger.middleware({ method: 'GET', originalUrl: '/api/v3/pet' }, {}, () => {
      called = true;
    });
    assert.equal(called, true);
    assert.deepEqual(logs, ['[GET] /api/v3/pet']);

    process.env.NODE_ENV = 'test';
    logs.length = 0;
    called = false;
    accessLogger.middleware({ method: 'GET', originalUrl: '/quiet' }, {}, () => {
      called = true;
    });
    assert.equal(called, true);
    assert.deepEqual(logs, []);
  } finally {
    console.log = originalLog;
    if (previousEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousEnv;
    }
  }
});

test('not-found middleware defers when headers are already sent', () => {
  let called = false;
  notFound.middleware({}, { headersSent: true }, () => {
    called = true;
  });
  assert.equal(called, true);
});

test('not-found middleware renders a negotiated 404 response', () => {
  let payload;
  const req = {
    method: 'GET',
    originalUrl: '/missing',
    app: {
      locals: {
        plugins: {
          respond: {
            sendError(request, response, status, body) {
              payload = { request, response, status, body };
            },
          },
        },
      },
    },
  };
  const res = {};

  notFound.middleware(req, res, () => {
    assert.fail('next should not be called');
  });
  assert.equal(payload.request, req);
  assert.equal(payload.response, res);
  assert.equal(payload.status, 404);
  assert.deepEqual(payload.body, { message: 'Not found: GET /missing' });
});

test('error middleware preserves custom statuses and error details', () => {
  let sent;
  const req = {
    app: {
      locals: {
        plugins: {
          respond: {
            sendError(request, response, status, body) {
              sent = { request, response, status, body };
            },
          },
        },
      },
    },
  };
  const res = {};
  const error = Object.assign(new Error('Bad input'), { status: 422, errors: [{ path: '/name' }] });

  errorMiddleware.middleware(error, req, res, () => {
    assert.fail('next should not be called');
  });
  assert.deepEqual(sent.status, 422);
  assert.deepEqual(sent.body, { message: 'Bad input', errors: [{ path: '/name' }] });
});

test('error middleware falls back to JSON when the respond plugin is absent', () => {
  const req = { app: { locals: { plugins: {} } } };
  let status;
  let payload;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
  };

  errorMiddleware.middleware({ message: 'teapot', status: 418 }, req, res, () => {
    assert.fail('next should not be called');
  });
  assert.equal(status, 418);
  assert.deepEqual(payload, { message: 'teapot' });
});

test('error middleware normalizes invalid and missing errors', () => {
  const req = { app: { locals: { plugins: {} } } };
  let status;
  let payload;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
  };

  errorMiddleware.middleware({ status: 302 }, req, res, () => {
    assert.fail('next should not be called');
  });
  assert.equal(status, 500);
  assert.deepEqual(payload, { message: 'Internal Server Error' });

  errorMiddleware.middleware(null, req, res, () => {
    assert.fail('next should not be called');
  });
  assert.equal(status, 500);
  assert.deepEqual(payload, { message: 'Internal Server Error' });
});

test('error middleware delegates when headers are already sent', () => {
  let forwarded;
  const error = new Error('already started');

  errorMiddleware.middleware(error, {}, { headersSent: true }, (received) => {
    forwarded = received;
  });
  assert.equal(forwarded, error);
});
