// Integration tests for the home domain (GET /): upcoming conferences,
// ordering, and the empty state.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bootApp, getPage } from '../../test/helpers.js';

let ctx;

before(async () => {
  ctx = await bootApp();
});

after(async () => {
  await ctx.cleanup();
});

test('home lists upcoming conferences, soonest first', async () => {
  const conferences = await ctx.store.list('conferences');
  const { status, html } = await getPage(ctx.baseUrl, '/');
  assert.equal(status, 200);
  assert.match(html, /Upcoming conferences/);
  assert.match(html, /DevSummit/);
  assert.match(html, /DataDays/);
  // Soonest first: conference 1 (DevSummit) before conference 2 (DataDays).
  assert.ok(html.indexOf('DevSummit') < html.indexOf('DataDays'));
  assert.match(html, /Bayfront Convention Center, San Francisco/);
  assert.match(html, /Lakeview Conference Hall, Chicago/);
  assert.match(html, new RegExp(`/conferences/${conferences[0].id}"`));
  assert.match(html, new RegExp(`/conferences/${conferences[0].id}/schedule"`));
  assert.match(html, new RegExp(`/conferences/${conferences[0].id}/sessions/new"`));
});

test('home falls back to name order when start dates tie', async () => {
  const first = await ctx.store.get('conferences', '1');
  await ctx.store.put('conferences', '3', {
    id: '3',
    name: 'Aaa Early Bird',
    description: 'Same start date as DevSummit, earlier alphabetically.',
    venue: 'Nowhere',
    startDate: first.startDate,
    endDate: first.endDate,
    days: first.days,
    rooms: first.rooms,
  });
  const { status, html } = await getPage(ctx.baseUrl, '/');
  assert.equal(status, 200);
  assert.ok(html.indexOf('Aaa Early Bird') < html.indexOf('DevSummit'));
  await ctx.store.delete('conferences', '3');
});

test('home renders an empty state when no conference is upcoming', async () => {
  for (const conference of await ctx.store.list('conferences')) {
    await ctx.store.delete('conferences', conference.id);
  }
  const { status, html } = await getPage(ctx.baseUrl, '/');
  assert.equal(status, 200);
  assert.match(html, /No upcoming conferences/);
});