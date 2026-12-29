import assert from 'node:assert/strict';
import { test } from 'node:test';

import accessLogger from '../middleware/00-access-logger.js';
import securityHeaders from '../middleware/01-security-headers.js';
import authRateLimit from '../middleware/05-auth-rate-limit.js';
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

test('access logger redacts passwords from logged URLs', () => {
  const previousEnv = process.env.NODE_ENV;
  const originalLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.join(' '));

  try {
    process.env.NODE_ENV = 'development';
    accessLogger.middleware(
      { method: 'GET', originalUrl: '/api/v3/user/login?username=user1&password=s3cret&other=1' },
      {},
      () => {},
    );
    assert.deepEqual(logs, ['[GET] /api/v3/user/login?username=user1&password=[redacted]&other=1']);
    assert.equal(logs.join(' ').includes('s3cret'), false);
  } finally {
    console.log = originalLog;
    if (previousEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousEnv;
    }
  }
});

test('security headers middleware sets hardening headers', () => {
  const headers = {};
  const res = {
    setHeader(name, value) {
      headers[name] = value;
    },
  };
  let called = false;
  securityHeaders.middleware({}, res, () => {
    called = true;
  });
  assert.equal(called, true);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'DENY');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.equal(headers['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.equal(headers['Cross-Origin-Resource-Policy'], 'same-origin');
  const csp = headers['Content-Security-Policy'];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'self'/);
});

test('rate limiter only counts POST submissions to credential endpoints', () => {
  const uniqueIp = `unit-test-${Date.now()}-${Math.random()}`;

  // Non-auth paths pass through untouched.
  let passed;
  authRateLimit.middleware({ method: 'POST', path: '/api/v3/pet', ip: uniqueIp }, {}, (error) => {
    passed = error;
  });
  assert.equal(passed, undefined);

  // GET on a protected path (the OAuth form) does not consume budget.
  passed = 'unset';
  authRateLimit.middleware({ method: 'GET', path: '/api/v3/user/login', ip: uniqueIp }, {}, (error) => {
    passed = error;
  });
  assert.equal(passed, undefined);

  // A credential submission proceeds without error.
  passed = 'unset';
  const res = {
    setHeader() {},
  };
  authRateLimit.middleware(
    { method: 'POST', path: '/api/v3/user/login', ip: uniqueIp },
    res,
    (error) => {
      passed = error;
    },
  );
  assert.equal(passed, undefined);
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
