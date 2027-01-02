// Unit tests for the submission-form validation (sessions.schema.js).
// Pure functions — no app boot needed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMITS, validateSubmission } from './sessions.schema.js';

const CONFERENCE = {
  id: '1',
  days: ['2027-03-01', '2027-03-02'],
  rooms: ['Hall A', 'Hall B'],
};

const VALID = {
  title: 'A Short Talk',
  abstract: 'Why short talks are the best talks.',
  speakerNames: 'Ada Sterling',
  day: '2027-03-01',
  room: 'Hall A',
  start: '09:00',
  end: '10:00',
};

function fieldsOf(errors) {
  return errors.map((error) => error.field);
}

test('a valid submission produces no errors and normalized values', () => {
  const { errors, values, speakerNames } = validateSubmission(VALID, CONFERENCE);
  assert.deepEqual(errors, []);
  assert.equal(values.title, 'A Short Talk');
  assert.deepEqual(speakerNames, ['Ada Sterling']);
});

test('input is trimmed and missing body yields every required-field error', () => {
  const { errors } = validateSubmission({ title: '  Padded  ', abstract: undefined }, CONFERENCE);
  const { values } = validateSubmission({ title: '  Padded  ' }, CONFERENCE);
  assert.equal(values.title, 'Padded');
  assert.ok(fieldsOf(errors).includes('abstract'));

  const fromNothing = validateSubmission(undefined, CONFERENCE);
  assert.deepEqual(fieldsOf(fromNothing.errors).sort(), [
    'abstract',
    'day',
    'end',
    'room',
    'speakerNames',
    'start',
    'title',
  ]);
});

test('title and abstract length limits are enforced', () => {
  const longTitle = validateSubmission({ ...VALID, title: 'x'.repeat(LIMITS.title + 1) }, CONFERENCE);
  assert.deepEqual(fieldsOf(longTitle.errors), ['title']);

  const longAbstract = validateSubmission(
    { ...VALID, abstract: 'x'.repeat(LIMITS.abstract + 1) },
    CONFERENCE,
  );
  assert.deepEqual(fieldsOf(longAbstract.errors), ['abstract']);
});

test('speaker names are required, parsed, deduped case-insensitively, and capped', () => {
  const { speakerNames } = validateSubmission(
    { ...VALID, speakerNames: 'Ada Sterling, ada sterling , Bo,  ,Ci' },
    CONFERENCE,
  );
  assert.deepEqual(speakerNames, ['Ada Sterling', 'Bo', 'Ci']);

  const none = validateSubmission({ ...VALID, speakerNames: ' , , ' }, CONFERENCE);
  assert.deepEqual(fieldsOf(none.errors), ['speakerNames']);

  const many = validateSubmission(
    {
      ...VALID,
      speakerNames: Array.from({ length: LIMITS.maxSpeakers + 1 }, (_, i) => `Speaker ${i}`).join(','),
    },
    CONFERENCE,
  );
  assert.deepEqual(fieldsOf(many.errors), ['speakerNames']);

  const longName = validateSubmission(
    { ...VALID, speakerNames: 'x'.repeat(LIMITS.speakerName + 1) },
    CONFERENCE,
  );
  assert.deepEqual(fieldsOf(longName.errors), ['speakerNames']);
});

test('day and room must be members of the conference', () => {
  const { errors } = validateSubmission(
    { ...VALID, day: '2027-04-01', room: 'Hall Z' },
    CONFERENCE,
  );
  assert.deepEqual(fieldsOf(errors), ['day', 'room']);
  assert.match(errors[0].message, /2027-03-01, 2027-03-02/);
  assert.match(errors[1].message, /Hall A, Hall B/);
});

test('times must be valid HH:MM with end after start', () => {
  const badFormat = validateSubmission({ ...VALID, start: '25:00', end: '9am' }, CONFERENCE);
  assert.deepEqual(fieldsOf(badFormat.errors), ['start', 'end']);

  const reversed = validateSubmission({ ...VALID, start: '10:00', end: '10:00' }, CONFERENCE);
  assert.deepEqual(fieldsOf(reversed.errors), ['end']);
  assert.match(reversed.errors[0].message, /after the start/);

  const backwards = validateSubmission({ ...VALID, start: '11:00', end: '10:00' }, CONFERENCE);
  assert.deepEqual(fieldsOf(backwards.errors), ['end']);
});