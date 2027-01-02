// HttpError: an error with an HTTP status attached. Route modules throw it
// for expected failures (missing resources, invalid input); the global error
// middleware (middleware/90-errors.js) turns it into an HTML error page.
// Unexpected errors (no status) become 500s with a generic client message.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

// Valid HTTP status for an error, defaulting to 500 for anything else.
export function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  return 500;
}