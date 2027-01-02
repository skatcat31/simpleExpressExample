// Integration tests for the conferences domain: detail page rendering and
// 404s.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, getPage } from '../../test/helpers.js';

let ctx;
let conference;

before(async () => {
  ctx = await bootApp();
  conference = await ctx.store.get('conferences', '1');
});

after(async () => {
  await ctx.cleanup();
});

test('conference detail renders metadata, program, and speakers', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}`);
  assert.equal(status, 200);
  assert.match(html, /DevSummit/);
  assert.match(html, /Bayfront Convention Center, San Francisco/);
  assert.match(html, new RegExp(conference.startDate));
  assert.match(html, new RegExp(conference.endDate));
  // Published program with links to session pages.
  assert.match(html, /Opening Keynote: The Next Platform Decade/);
  assert.match(html, new RegExp(`/conferences/${conference.id}/sessions/1"`));
  // The submitted seed session is NOT part of the public program.
  assert.doesNotMatch(html, /Panel: Observability in Production/);
  // Speakers appearing in the program are listed and linked.
  assert.match(html, /Ada Sterling/);
  assert.match(html, new RegExp(`/conferences/${conference.id}/speakers/1"`));
  assert.match(html, /Submit a session/);
  assert.match(html, new RegExp(`/conferences/${conference.id}/schedule"`));
});

test('conference detail 404s for an unknown conference', async () => {
  const { status, html } = await getPage(ctx.baseUrl, '/conferences/999');
  assert.equal(status, 404);
  assert.match(html, /404 — page not found/);
  assert.match(html, /Conference 999 not found/);
});

test('conference detail 404s for a non-numeric id', async () => {
  const { status } = await getPage(ctx.baseUrl, '/conferences/not-a-real-id');
  assert.equal(status, 404);
});