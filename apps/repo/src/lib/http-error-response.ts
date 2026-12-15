// The server side of HttpError: lib's toHttpErrorResponse, so a Domain's fetch handler answers an
// HttpError thrown by lib (claims, migrate, the queue) and by repo alike. Server-only; clients import
// http-error.ts, never this.
export { toHttpErrorResponse } from "@githost/lib/http-error-response";
