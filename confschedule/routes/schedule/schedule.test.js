// Integration tests for the schedule domain's grid page: day x room
// rendering, the ?day= filter, invalid filters, and 404s.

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

test('grid renders days x rooms with published sessions only', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/schedule`);
  assert.equal(status, 200);
  assert.match(html, /DevSummit/);
  assert.match(html, /schedule/);
  // Room columns and day rows.
  assert.match(html, /Main Hall/);
  assert.match(html, /Workshop Room/);
  assert.match(html, new RegExp(conference.days[0]));
  assert.match(html, new RegExp(conference.days[1]));
  // Published sessions appear, linked to their detail pages.
  assert.match(html, /Opening Keynote: The Next Platform Decade/);
  assert.match(html, new RegExp(`/conferences/${conference.id}/sessions/1"`));
  // The submitted seed session stays out of the public schedule.
  assert.doesNotMatch(html, /Panel: Observability in Production/);
  // "All days" is the active filter by default.
  assert.match(html, /href="[^"]*\/schedule" aria-current="page">All days/);
});

test('?day= filters the grid to one conference day', async () => {
  const day = conference.days[1];
  const { status, html } = await getPage(
    ctx.baseUrl,
    `/conferences/${conference.id}/schedule?day=${day}`,
  );
  assert.equal(status, 200);
  // Day-two session is present...
  assert.match(html, /Testing Server-Rendered Apps/);
  // ...day-one-only sessions are gone.
  assert.doesNotMatch(html, /Opening Keynote/);
  // The filter chip for the selected day is active.
  assert.match(html, new RegExp(`\\?day=${day}" aria-current="page">`));
});

test('an unknown ?day= is a 400 with a clear message', async () => {
  const { status, html } = await getPage(
    ctx.baseUrl,
    `/conferences/${conference.id}/schedule?day=2020-01-01`,
  );
  assert.equal(status, 400);
  assert.match(html, /Unknown day/);
  assert.match(html, new RegExp(conference.days[0]));
});

test('grid 404s for an unknown conference', async () => {
  const { status, html } = await getPage(ctx.baseUrl, '/conferences/999/schedule');
  assert.equal(status, 404);
  assert.match(html, /Conference 999 not found/);
});

test('grid renders empty cells when a conference has no published sessions', async () => {
  for (const session of await ctx.store.list('sessions')) {
    await ctx.store.delete('sessions', session.id);
  }
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/schedule`);
  assert.equal(status, 200);
  assert.match(html, /Main Hall/);
  assert.match(html, /class="free">—/);
  assert.doesNotMatch(html, /Opening Keynote/);
});