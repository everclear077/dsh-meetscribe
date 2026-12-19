/** User-facing validation failure; the HTTP layer maps it to 400. */
export class ValidationError extends Error {
  override readonly name = 'ValidationError'
}

/** Error carrying an explicit HTTP status. */
export class HttpError extends Error {
  override readonly name = 'HttpError'

  constructor(readonly status: number, message: string) {
    super(message)
  }
}