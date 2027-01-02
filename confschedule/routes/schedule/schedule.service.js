// Schedule domain service: the day x room grid and the room-slot conflict
// rule. Colocated here (not a plugin) because it is domain logic for the
// schedule domain; the sessions domain imports findConflict to guard
// submission and publishing.
//
// Times are naive 'HH:MM' strings within a conference day; dates are ISO
// 'YYYY-MM-DD' strings. Both compare correctly with plain string
// comparisons, and toMinutes() gives exact arithmetic for overlaps.

// 'HH:MM' -> minutes since midnight. Returns NaN for malformed input, which
// makes overlap checks fail closed (no phantom conflicts from bad data).
export function toMinutes(time) {
  if (typeof time !== 'string') {
    return Number.NaN;
  }
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) {
    return Number.NaN;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    return Number.NaN;
  }
  return hours * 60 + minutes;
}

// Half-open interval overlap: [aStart, aEnd) meets [bStart, bEnd) when each
// starts before the other ends. Back-to-back sessions (end == next start)
// do NOT overlap.
export function overlaps(a, b) {
  const aStart = toMinutes(a.start);
  const aEnd = toMinutes(a.end);
  const bStart = toMinutes(b.start);
  const bEnd = toMinutes(b.end);
  if (
    !Number.isFinite(aStart) ||
    !Number.isFinite(aEnd) ||
    !Number.isFinite(bStart) ||
    !Number.isFinite(bEnd)
  ) {
    return false;
  }
  return aStart < bEnd && bStart < aEnd;
}

function byStart(a, b) {
  return toMinutes(a.start) - toMinutes(b.start);
}

// The conflict rule: a session cannot be placed in a room-slot that overlaps
// an existing PUBLISHED session in the same room (same conference, same day).
// candidate: { conferenceId, day, room, start, end }. Returns the earliest
// conflicting published session, or null when the slot is free.
export function findConflict(candidate, sessions) {
  const conflicts = sessions.filter(
    (session) =>
      session.status === 'published' &&
      String(session.conferenceId) === String(candidate.conferenceId) &&
      session.day === candidate.day &&
      session.room === candidate.room &&
      overlaps(candidate, session),
  );
  if (conflicts.length === 0) {
    return null;
  }
  return conflicts.sort(byStart)[0];
}

// Build the day x room grid. rows are days, columns are rooms; each cell
// holds the published sessions placed in that room on that day, sorted by
// start time. `days` restricts the rendered columns (the ?day= filter);
// it defaults to every conference day.
export function buildGrid(conference, sessions, { days } = {}) {
  const gridDays = days ?? conference.days;
  const rooms = conference.rooms;
  const published = sessions.filter(
    (session) =>
      session.status === 'published' && String(session.conferenceId) === String(conference.id),
  );
  const rows = gridDays.map((day) => ({
    day,
    cells: rooms.map((room) => ({
      room,
      sessions: published
        .filter((session) => session.day === day && session.room === room)
        .sort(byStart),
    })),
  }));
  return { days: gridDays, rooms, rows };
}

// Published sessions of one conference grouped by day (for the conference
// detail page's program summary), each group sorted by start time.
export function programByDay(conference, sessions) {
  const published = sessions.filter(
    (session) =>
      session.status === 'published' && String(session.conferenceId) === String(conference.id),
  );
  return conference.days
    .map((day) => ({
      day,
      sessions: published.filter((session) => session.day === day).sort(byStart),
    }))
    .filter((group) => group.sessions.length > 0);
}