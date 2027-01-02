// Submission-form validation, colocated with the sessions domain. Pure
// functions, no Express imports, so it stays unit-testable.
//
// validateSubmission() checks shape and membership only (required fields,
// lengths, day/room membership, time format and order). The room-slot
// conflict rule lives in the schedule domain (schedule.service.js) and is
// applied by the routes after validation passes.

import { toMinutes } from '../schedule/schedule.service.js';

export const LIMITS = {
  title: 120,
  abstract: 2000,
  speakerName: 80,
  maxSpeakers: 10,
};

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Returns { errors, values, speakerNames }:
//  - errors: [{ field, message }] — empty when the submission is valid
//  - values: normalized field values (for re-rendering the form)
//  - speakerNames: parsed, deduped speaker names from the comma-separated input
export function validateSubmission(body, conference) {
  const input = body ?? {};
  const errors = [];
  const values = {
    title: asText(input.title),
    abstract: asText(input.abstract),
    speakerNames: asText(input.speakerNames),
    day: asText(input.day),
    room: asText(input.room),
    start: asText(input.start),
    end: asText(input.end),
  };

  if (!values.title) {
    errors.push({ field: 'title', message: 'Title is required.' });
  } else if (values.title.length > LIMITS.title) {
    errors.push({ field: 'title', message: `Title must be ${LIMITS.title} characters or fewer.` });
  }

  if (!values.abstract) {
    errors.push({ field: 'abstract', message: 'Abstract is required.' });
  } else if (values.abstract.length > LIMITS.abstract) {
    errors.push({
      field: 'abstract',
      message: `Abstract must be ${LIMITS.abstract} characters or fewer.`,
    });
  }

  const speakerNames = [];
  const seen = new Set();
  for (const rawName of values.speakerNames.split(',')) {
    const name = rawName.trim();
    if (name === '') {
      continue;
    }
    const dedupeKey = name.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    speakerNames.push(name);
  }
  if (speakerNames.length === 0) {
    errors.push({ field: 'speakerNames', message: 'At least one speaker name is required.' });
  } else if (speakerNames.length > LIMITS.maxSpeakers) {
    errors.push({
      field: 'speakerNames',
      message: `At most ${LIMITS.maxSpeakers} speakers per session.`,
    });
  }
  const tooLongName = speakerNames.find((name) => name.length > LIMITS.speakerName);
  if (tooLongName !== undefined) {
    errors.push({
      field: 'speakerNames',
      message: `Speaker names must be ${LIMITS.speakerName} characters or fewer ("${tooLongName.slice(0, LIMITS.speakerName)}...").`,
    });
  }

  if (!values.day) {
    errors.push({ field: 'day', message: 'Day is required.' });
  } else if (!conference.days.includes(values.day)) {
    errors.push({
      field: 'day',
      message: `Day must be one of the conference days: ${conference.days.join(', ')}.`,
    });
  }

  if (!values.room) {
    errors.push({ field: 'room', message: 'Room is required.' });
  } else if (!conference.rooms.includes(values.room)) {
    errors.push({
      field: 'room',
      message: `Room must be one of the conference rooms: ${conference.rooms.join(', ')}.`,
    });
  }

  const startMinutes = toMinutes(values.start);
  const endMinutes = toMinutes(values.end);
  if (Number.isNaN(startMinutes)) {
    errors.push({ field: 'start', message: 'Start time must be HH:MM in 24-hour format.' });
  }
  if (Number.isNaN(endMinutes)) {
    errors.push({ field: 'end', message: 'End time must be HH:MM in 24-hour format.' });
  }
  if (!Number.isNaN(startMinutes) && !Number.isNaN(endMinutes) && endMinutes <= startMinutes) {
    errors.push({ field: 'end', message: 'End time must be after the start time.' });
  }

  return { errors, values, speakerNames };
}