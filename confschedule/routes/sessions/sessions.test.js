// Integration tests for the sessions domain: the public submission form
// (validation, conflicts, speaker resolution), session detail pages, and
// the organizer-gated publish workflow.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ORGANIZER_KEY, bootApp, getPage, postForm, postJson } from '../../test/helpers.js';

let ctx;
let conference;

before(async () => {
  ctx = await bootApp();
  conference = await ctx.store.get('conferences', '1');
});

after(async () => {
  await ctx.cleanup();
});

// --- submission form ------------------------------------------------------

test('the submission form renders with conference days and rooms', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/sessions/new`);
  assert.equal(status, 200);
  assert.match(html, /Submit a session to DevSummit/);
  assert.match(html, new RegExp(`action="/conferences/${conference.id}/sessions/new"`));
  assert.match(html, new RegExp(`<option value="${conference.days[0]}"`));
  assert.match(html, new RegExp(`<option value="${conference.rooms[0]}"`));
});

test('the submission form 404s for an unknown conference', async () => {
  const { status } = await getPage(ctx.baseUrl, '/conferences/999/sessions/new');
  assert.equal(status, 404);
});

test('a valid submission stores a submitted session and redirects with a flash', async () => {
  const fields = {
    title: 'Lightning Talk: File Stores',
    abstract: 'Why JSON files never let you down.',
    speakerNames: 'Jonae Smith',
    day: conference.days[1],
    room: 'Workshop Room',
    start: '14:00',
    end: '14:30',
  };
  const res = await postForm(ctx.baseUrl, `/conferences/${conference.id}/sessions/new`, fields);
  assert.equal(res.status, 302);
  const location = res.headers.get('location');
  assert.match(location, /^\/conferences\/1\/sessions\/\d+\?flash=submitted$/);

  const sessionId = location.match(/sessions\/(\d+)/)[1];
  const session = await ctx.store.get('sessions', sessionId);
  assert.equal(session.status, 'submitted');
  assert.equal(session.title, 'Lightning Talk: File Stores');
  assert.equal(session.conferenceId, '1');
  assert.equal(session.publishedAt, null);
  // The new speaker was auto-created and attached.
  const speakers = await ctx.store.list('speakers');
  const created = speakers.find((speaker) => speaker.name === 'Jonae Smith');
  assert.ok(created, 'new speaker should be created');
  assert.deepEqual(session.speakerIds, [created.id]);

  // Following the redirect shows the flash banner and the session page.
  const page = await getPage(ctx.baseUrl, location);
  assert.equal(page.status, 200);
  assert.match(page.html, /Thanks! Your session was submitted/);
  assert.match(page.html, /Lightning Talk: File Stores/);
  assert.match(page.html, /badge-pending">Pending review/);
});

test('submission reuses existing speakers by name and creates the rest', async () => {
  const fields = {
    title: 'Pair Talk',
    abstract: 'Two speakers, one stage.',
    speakerNames: 'ada sterling, New Speaker',
    day: conference.days[1],
    room: 'Workshop Room',
    start: '15:00',
    end: '15:45',
  };
  const res = await postForm(ctx.baseUrl, `/conferences/${conference.id}/sessions/new`, fields);
  assert.equal(res.status, 302);
  const sessionId = res.headers.get('location').match(/sessions\/(\d+)/)[1];
  const session = await ctx.store.get('sessions', sessionId);
  // Ada Sterling already exists (id '1'); the second name is new.
  assert.ok(session.speakerIds.includes('1'));
  assert.equal(session.speakerIds.length, 2);
  const newSpeaker = (await ctx.store.list('speakers')).find((s) => s.name === 'New Speaker');
  assert.ok(newSpeaker);
  assert.ok(session.speakerIds.includes(newSpeaker.id));
});

test('an invalid submission re-renders the form with inline errors and preserved values', async () => {
  const res = await postForm(ctx.baseUrl, `/conferences/${conference.id}/sessions/new`, {
    title: 'Preserved Title',
    abstract: 'x',
    speakerNames: 'Someone',
    day: '2020-01-01',
    room: 'Hall Z',
    start: '09:00',
    end: '10:00',
  });
  assert.equal(res.status, 422);
  assert.match(res.html, /Please fix the following/);
  assert.match(res.html, /Day must be one of the conference days/);
  assert.match(res.html, /Room must be one of the conference rooms/);
  // Values are preserved for the retry.
  assert.match(res.html, /value="Preserved Title"/);
  assert.match(res.html, /value="Someone"/);
});

test('a submission conflicting with a published session is rejected with 409', async () => {
  // Seed session 2 occupies Main Hall on day one, 10:30-11:30.
  const res = await postForm(ctx.baseUrl, `/conferences/${conference.id}/sessions/new`, {
    title: 'Overlap Attempt',
    abstract: 'This slot is taken.',
    speakerNames: 'Someone Else',
    day: conference.days[0],
    room: 'Main Hall',
    start: '11:00',
    end: '12:00',
  });
  assert.equal(res.status, 409);
  // EJS escapes the quotes around the session title as &#34;.
  assert.match(res.html, /overlaps &#34;Scaling Express Apps the Simple Way&#34;/);
  // Nothing was stored.
  const sessions = await ctx.store.list('sessions');
  assert.equal(sessions.some((s) => s.title === 'Overlap Attempt'), false);
});

// --- session detail -------------------------------------------------------

test('session detail renders a published session', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/sessions/1`);
  assert.equal(status, 200);
  assert.match(html, /Opening Keynote: The Next Platform Decade/);
  assert.match(html, /badge-published">Published/);
  assert.match(html, /Where application frameworks are heading next/);
  assert.match(html, new RegExp(`/conferences/${conference.id}/speakers/1"`));
});

test('session detail renders a submitted session as pending', async () => {
  const { status, html } = await getPage(ctx.baseUrl, `/conferences/${conference.id}/sessions/5`);
  assert.equal(status, 200);
  assert.match(html, /Panel: Observability in Production/);
  assert.match(html, /badge-pending">Pending review/);
});

test('session detail 404s for unknown sessions and other conferences', async () => {
  assert.equal((await getPage(ctx.baseUrl, `/conferences/${conference.id}/sessions/999`)).status, 404);
  // Session 1 belongs to conference 1; asking under conference 2 hides it.
  assert.equal((await getPage(ctx.baseUrl, '/conferences/2/sessions/1')).status, 404);
  // An unknown conference 404s before the session is even looked up.
  const { status, html } = await getPage(ctx.baseUrl, '/conferences/999/sessions/1');
  assert.equal(status, 404);
  assert.match(html, /Conference 999 not found/);
});

// --- publish workflow -----------------------------------------------------

test('publishing without a valid organizer key is rejected with 401 JSON', async () => {
  const target = `/conferences/${conference.id}/sessions/5/publish`;
  const missing = await postJson(ctx.baseUrl, target);
  assert.equal(missing.status, 401);
  assert.match(missing.json.error, /X-Organizer-Key/);

  const wrong = await postJson(ctx.baseUrl, target, { headers: { 'x-organizer-key': 'nope' } });
  assert.equal(wrong.status, 401);

  // Same length as the real key but wrong: still 401 (constant-time compare).
  const sameLength = ORGANIZER_KEY.length;
  const decoy = `${ORGANIZER_KEY.slice(0, sameLength - 1)}X`;
  const decoyRes = await postJson(ctx.baseUrl, target, { headers: { 'x-organizer-key': decoy } });
  assert.equal(decoyRes.status, 401);
});

test('publishing fails closed when the organizer key env is unset', async () => {
  const saved = process.env.CONFSCHEDULE_ORGANIZER_KEY;
  delete process.env.CONFSCHEDULE_ORGANIZER_KEY;
  try {
    const res = await postJson(ctx.baseUrl, `/conferences/${conference.id}/sessions/5/publish`, {
      headers: { 'x-organizer-key': ORGANIZER_KEY },
    });
    assert.equal(res.status, 401);
  } finally {
    process.env.CONFSCHEDULE_ORGANIZER_KEY = saved;
  }
});

test('publishing with the key publishes the session into the schedule', async () => {
  const res = await postJson(ctx.baseUrl, `/conferences/${conference.id}/sessions/5/publish`, {
    headers: { 'x-organizer-key': ORGANIZER_KEY },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, id: '5', status: 'published' });

  const session = await ctx.store.get('sessions', '5');
  assert.equal(session.status, 'published');
  assert.ok(session.publishedAt);

  // The published session now appears in the public grid.
  const grid = await getPage(ctx.baseUrl, `/conferences/${conference.id}/schedule`);
  assert.match(grid.html, /Panel: Observability in Production/);
});

test('publishing the same session again is a 409', async () => {
  const res = await postJson(ctx.baseUrl, `/conferences/${conference.id}/sessions/5/publish`, {
    headers: { 'x-organizer-key': ORGANIZER_KEY },
  });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /already published/);
});

test('publishing into an occupied slot is a 409 with a clear message', async () => {
  // Insert a submitted session that overlaps published seed session 1
  // (Main Hall, day one, 09:00-10:00) directly through the store, so the
  // submission-side conflict check does not interfere.
  await ctx.store.put('sessions', '90', {
    id: '90',
    conferenceId: '1',
    title: 'Late Entry',
    abstract: 'Booked after the fact.',
    speakerIds: ['1'],
    day: conference.days[0],
    room: 'Main Hall',
    start: '09:30',
    end: '10:15',
    status: 'submitted',
    submittedAt: new Date().toISOString(),
    publishedAt: null,
  });
  const res = await postJson(ctx.baseUrl, `/conferences/${conference.id}/sessions/90/publish`, {
    headers: { 'x-organizer-key': ORGANIZER_KEY },
  });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /overlaps "Opening Keynote: The Next Platform Decade"/);
});

test('publishing an unknown session is a 404 JSON', async () => {
  const res = await postJson(ctx.baseUrl, `/conferences/${conference.id}/sessions/998/publish`, {
    headers: { 'x-organizer-key': ORGANIZER_KEY },
  });
  assert.equal(res.status, 404);
  assert.match(res.json.error, /Session not found/);
});

test('publishing a session of another conference is a 404 JSON', async () => {
  // Session 1 belongs to conference 1.
  const res = await postJson(ctx.baseUrl, '/conferences/2/sessions/1/publish', {
    headers: { 'x-organizer-key': ORGANIZER_KEY },
  });
  assert.equal(res.status, 404);
});