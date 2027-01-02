// Shared HTTP error type for every domain.
//
// Domains throw HttpError for expected failures (validation, auth, state
// machine conflicts); middleware/90-errors.js renders them — and anything
// unexpected — as the single error body shape used across the whole API:
// { error: { code, message } }.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export default { HttpError };