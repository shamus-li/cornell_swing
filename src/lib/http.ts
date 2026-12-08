// An error the workers answer with its status. `code` lets the manager tell specific failures apart, such as
// "stale" for an event saved elsewhere since it was opened.
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, options?: ErrorOptions) { super(message, options) }
}

export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}
