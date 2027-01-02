// Unit tests for the global middleware (direct calls with fakes): the
// defensive guards and error-code mappings that normal traffic never
// reaches. The integration paths are covered by the domain tests.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from './errors.js';
import errors from './middleware/90-errors.js';
import notFound from './middleware/80-not-found.js';

process.env.NODE_ENV = 'test';

function fakeResponse(headersSent = false) {
  return {
    headersSent,
    writableEnded: false,
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('80-not-found answers the standard error body', () => {
  const res = fakeResponse();
  let nextCalled = false;
  notFound.middleware({ method: 'GET', originalUrl: '/nope' }, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error.code, 'not_found');
  assert.match(res.body.error.message, /GET \/nope/);
});

test('80-not-found defers when the response already started', () => {
  const res = fakeResponse(true);
  let nextCalled = false;
  notFound.middleware({ method: 'GET', originalUrl: '/nope' }, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, null);
});

test('90-errors maps unexpected errors to a generic 500', () => {
  const res = fakeResponse();
  errors.middleware(new Error('secret internals'), { method: 'GET' }, res, () => {});
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: { code: 'internal', message: 'Internal Server Error' } });
});

test('90-errors logs 5xx server-side outside test mode', () => {
  const originalError = console.error;
  const logged = [];
  delete process.env.NODE_ENV;
  console.error = (...args) => logged.push(args);
  try {
    const res = fakeResponse();
    errors.middleware(new Error('boom'), { method: 'GET' }, res, () => {});
    assert.equal(res.statusCode, 500);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], '[error]');
    assert.equal(logged[0][1], 'boom');
  } finally {
    process.env.NODE_ENV = 'test';
    console.error = originalError;
  }
});

test('90-errors defers when the response already started', () => {
  const res = fakeResponse(true);
  const error = new Error('boom');
  let forwarded = null;
  errors.middleware(error, { method: 'GET' }, res, (err) => {
    forwarded = err;
  });
  assert.equal(forwarded, error);
  assert.equal(res.statusCode, null);
});

test('90-errors maps body-parser oversized payloads', () => {
  const res = fakeResponse();
  const error = Object.assign(new Error('request entity too large'), {
    status: 413,
    type: 'entity.too.large',
  });
  errors.middleware(error, { method: 'POST' }, res, () => {});
  assert.equal(res.statusCode, 413);
  assert.equal(res.body.error.code, 'payload_too_large');
});

test('90-errors keeps HttpError codes and falls back on empty messages', () => {
  const conflict = fakeResponse();
  errors.middleware(new HttpError(409, 'invalid_transition', 'nope'), { method: 'POST' }, conflict, () => {});
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.body.error.code, 'invalid_transition');
  assert.equal(conflict.body.error.message, 'nope');

  const empty = fakeResponse();
  const messageless = new Error('');
  messageless.status = 400;
  errors.middleware(messageless, { method: 'POST' }, empty, () => {});
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.body.error.code, 'bad_request');
  assert.equal(empty.body.error.message, 'Request failed');
});