// Integration tests for the speakers domain: profile pages with their
// sessions, and 404s.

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

test('speaker profile renders bio and sessions with status badges', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/speakers/1`);
  assert.equal(status, 200);
  assert.match(html, /Ada Sterling/);
  assert.match(html, /Platform engineer focused on convention-over-configuration/);
  // Ada's sessions at this conference, linked to their detail pages.
  assert.match(html, /Opening Keynote: The Next Platform Decade/);
  assert.match(html, new RegExp(`/conferences/${conference.id}/sessions/1"`));
  assert.match(html, /badge-published">Published/);
  // The submitted panel (co-speaker Ada) shows as pending.
  assert.match(html, /Panel: Observability in Production/);
  assert.match(html, /badge-pending">Pending/);
});

test('speaker profile sorts same-day sessions by start time', async () => {
  // Malik Chen has two sessions on day one (10:00 and 10:30).
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/speakers/2`);
  assert.equal(status, 200);
  assert.match(html, /Hands-on: Domain-First File Layout/);
  assert.match(html, /Scaling Express Apps the Simple Way/);
  assert.ok(
    html.indexOf('Hands-on: Domain-First File Layout') <
      html.indexOf('Scaling Express Apps the Simple Way'),
    'the 10:00 session should render before the 10:30 session',
  );
});

test('speaker with no sessions at the conference still renders a profile', async () => {
  // Malik Chen only speaks at conference 1; ask about conference 2.
  const { status, html } = await getPage(ctx.baseUrl, '/conferences/2/speakers/2');
  assert.equal(status, 200);
  assert.match(html, /Malik Chen/);
  assert.match(html, /No sessions listed for this speaker/);
});

test('unknown speaker 404s', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/speakers/999`);
  assert.equal(status, 404);
  assert.match(html, /Speaker 999 not found/);
});

test('unknown conference 404s even for a known speaker', async () => {
  const { status, html } = await getPage(ctx.baseUrl, '/conferences/999/speakers/1');
  assert.equal(status, 404);
  assert.match(html, /Conference 999 not found/);
});