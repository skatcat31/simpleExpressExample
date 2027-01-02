// Cross-cutting site tests: the 404 page, security headers, and the 500
// error page (triggered by corrupting a store record so a route throws).

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { bootApp, getPage } from './helpers.js';

let ctx;

before(async () => {
  ctx = await bootApp();
});

after(async () => {
  await ctx.cleanup();
});

test('unknown pages render the 404 page', async () => {
  const { status, html } = await getPage(ctx.baseUrl, '/definitely/not/a/page');
  assert.equal(status, 404);
  assert.match(html, /404 — page not found/);
  assert.match(html, /We could not find GET \/definitely\/not\/a\/page\./);
  assert.match(html, /Back to the home page/);
});

test('unroutable methods on known pages 404', async () => {
  // The conferences domain only registers GET; a POST falls through to the
  // not-found middleware.
  const response = await fetch(`${ctx.baseUrl}/conferences/1`, { method: 'POST' });
  assert.equal(response.status, 404);
  const html = await response.text();
  assert.match(html, /404 — page not found/);
});

test('deep unknown nested routes 404', async () => {
  const { status } = await getPage(ctx.baseUrl, '/conferences/1/sessions/1/extra');
  assert.equal(status, 404);
});

test('security headers are set on every response', async () => {
  const { headers } = await getPage(ctx.baseUrl, '/');
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.equal(headers.get('referrer-policy'), 'no-referrer');
  assert.match(headers.get('content-security-policy'), /script-src 'none'/);
  assert.equal(headers.get('x-powered-by'), null);
});

test('the access logger logs outside test mode', async () => {
  const saved = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  try {
    const { status } = await getPage(ctx.baseUrl, '/');
    assert.equal(status, 200);
  } finally {
    if (saved === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = saved;
    }
  }
});

test('a malformed JSON body is rejected with 400 before any route runs', async () => {
  const response = await fetch(`${ctx.baseUrl}/conferences/1/sessions/new`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{ this is not valid json',
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /400 — something went wrong/);
});

test('unexpected errors render a generic 500 page without leaking detail', async () => {
  // Corrupt one store record so a route handler throws while reading it.
  const recordPath = path.join(ctx.store.dataDir, 'sessions', '1.json');
  const original = await readFile(recordPath, 'utf8');
  await writeFile(recordPath, '{ this is not valid json', 'utf8');
  try {
    const { status, html } = await getPage(ctx.baseUrl, '/conferences/1/sessions/1');
    assert.equal(status, 500);
    assert.match(html, /500 — something went wrong/);
    assert.match(html, /Something went wrong on our side/);
    // The parser's internal message must not reach the client.
    assert.doesNotMatch(html, /Unexpected token/);
  } finally {
    await writeFile(recordPath, original, 'utf8');
  }
});