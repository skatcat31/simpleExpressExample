// Unit tests for the schedule domain service: time parsing, the overlap
// rule (including boundary edges), findConflict, buildGrid, and
// programByDay. Pure functions — no app boot needed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGrid, findConflict, programByDay, toMinutes, overlaps } from './schedule.service.js';

const CONFERENCE = {
  id: '1',
  name: 'Test Conf',
  days: ['2027-03-01', '2027-03-02'],
  rooms: ['Hall A', 'Hall B'],
};

function session(overrides = {}) {
  return {
    id: 's1',
    conferenceId: '1',
    day: '2027-03-01',
    room: 'Hall A',
    start: '09:00',
    end: '10:00',
    status: 'published',
    ...overrides,
  };
}

test('toMinutes parses HH:MM and fails closed on malformed input', () => {
  assert.equal(toMinutes('00:00'), 0);
  assert.equal(toMinutes('09:30'), 570);
  assert.equal(toMinutes('23:59'), 1439);
  assert.ok(Number.isNaN(toMinutes('24:00')));
  assert.ok(Number.isNaN(toMinutes('09:60')));
  assert.ok(Number.isNaN(toMinutes('9:30')));
  assert.ok(Number.isNaN(toMinutes('0900')));
  assert.ok(Number.isNaN(toMinutes('')));
  assert.ok(Number.isNaN(toMinutes(null)));
  assert.ok(Number.isNaN(toMinutes(undefined)));
});

test('overlaps detects true overlap, containment, and identity', () => {
  const a = { start: '09:00', end: '10:00' };
  assert.equal(overlaps(a, { start: '09:30', end: '10:30' }), true); // partial
  assert.equal(overlaps(a, { start: '09:15', end: '09:45' }), true); // contained
  assert.equal(overlaps({ start: '09:15', end: '09:45' }, a), true); // container
  assert.equal(overlaps(a, { start: '09:00', end: '10:00' }), true); // identical
});

test('overlaps treats back-to-back slots as adjacent, not overlapping', () => {
  const a = { start: '09:00', end: '10:00' };
  assert.equal(overlaps(a, { start: '10:00', end: '11:00' }), false);
  assert.equal(overlaps({ start: '10:00', end: '11:00' }, a), false);
});

test('overlaps fails closed on malformed times', () => {
  assert.equal(overlaps({ start: '09:00', end: '10:00' }, { start: 'bad', end: '11:00' }), false);
  assert.equal(overlaps({ start: 'nope', end: '10:00' }, { start: '09:00', end: '10:00' }), false);
});

test('findConflict flags overlaps with published sessions in the same room-slot', () => {
  const published = [session({ id: 'p1', start: '09:30', end: '10:30' })];
  const candidate = { conferenceId: '1', day: '2027-03-01', room: 'Hall A', start: '10:00', end: '11:00' };
  const conflict = findConflict(candidate, published);
  assert.equal(conflict?.id, 'p1');
});

test('findConflict returns the earliest conflicting session', () => {
  const published = [
    session({ id: 'p2', start: '11:00', end: '12:00' }),
    session({ id: 'p1', start: '09:30', end: '10:30' }),
  ];
  const candidate = { conferenceId: '1', day: '2027-03-01', room: 'Hall A', start: '10:00', end: '11:30' };
  assert.equal(findConflict(candidate, published)?.id, 'p1');
});

test('findConflict ignores adjacent slots, other rooms, other days, other conferences, and unpublished sessions', () => {
  const candidate = { conferenceId: '1', day: '2027-03-01', room: 'Hall A', start: '10:00', end: '11:00' };
  assert.equal(findConflict(candidate, [session({ start: '09:00', end: '10:00' })]), null); // adjacent
  assert.equal(findConflict(candidate, [session({ room: 'Hall B' })]), null); // other room
  assert.equal(findConflict(candidate, [session({ day: '2027-03-02' })]), null); // other day
  assert.equal(findConflict(candidate, [session({ conferenceId: '2' })]), null); // other conference
  assert.equal(findConflict(candidate, [session({ status: 'submitted' })]), null); // not published
  assert.equal(findConflict(candidate, []), null);
});

test('buildGrid maps days x rooms with published sessions sorted by start', () => {
  const sessions = [
    session({ id: 'b', start: '11:00', end: '12:00' }),
    session({ id: 'a', start: '09:00', end: '10:00' }),
    session({ id: 'other-room', room: 'Hall B', start: '09:00', end: '10:00' }),
    session({ id: 'other-day', day: '2027-03-02', start: '09:00', end: '10:00' }),
    session({ id: 'unpublished', status: 'submitted', start: '13:00', end: '14:00' }),
    session({ id: 'other-conf', conferenceId: '2', start: '13:00', end: '14:00' }),
  ];
  const grid = buildGrid(CONFERENCE, sessions);
  assert.deepEqual(grid.days, CONFERENCE.days);
  assert.deepEqual(grid.rooms, CONFERENCE.rooms);
  assert.equal(grid.rows.length, 2);

  const dayOne = grid.rows[0];
  assert.equal(dayOne.day, '2027-03-01');
  const hallA = dayOne.cells[0];
  assert.equal(hallA.room, 'Hall A');
  // Sorted by start, published only, same conference only.
  assert.deepEqual(hallA.sessions.map((s) => s.id), ['a', 'b']);
  assert.deepEqual(dayOne.cells[1].sessions.map((s) => s.id), ['other-room']);

  const dayTwo = grid.rows[1];
  assert.deepEqual(dayTwo.cells[0].sessions.map((s) => s.id), ['other-day']);
});

test('buildGrid restricts rows to the given days (the ?day= filter)', () => {
  const grid = buildGrid(CONFERENCE, [], { days: ['2027-03-02'] });
  assert.deepEqual(grid.days, ['2027-03-02']);
  assert.equal(grid.rows.length, 1);
  assert.equal(grid.rows[0].day, '2027-03-02');
});

test('programByDay groups published sessions per day, sorted, skipping empty days', () => {
  const sessions = [
    session({ id: 'late', day: '2027-03-01', start: '11:00', end: '12:00' }),
    session({ id: 'early', day: '2027-03-01', start: '09:00', end: '10:00' }),
    session({ id: 'day2', day: '2027-03-02', start: '09:00', end: '10:00' }),
    session({ id: 'unpublished', day: '2027-03-02', status: 'submitted' }),
    session({ id: 'other-conf', conferenceId: '2', day: '2027-03-01' }),
  ];
  const program = programByDay(CONFERENCE, sessions);
  assert.deepEqual(program.map((group) => group.day), ['2027-03-01', '2027-03-02']);
  assert.deepEqual(program[0].sessions.map((s) => s.id), ['early', 'late']);
  assert.deepEqual(program[1].sessions.map((s) => s.id), ['day2']);
});

test('programByDay returns an empty list when nothing is published', () => {
  assert.deepEqual(programByDay(CONFERENCE, [session({ status: 'submitted' })]), []);
});