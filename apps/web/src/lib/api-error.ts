// A refusal from a service web calls: its status, message and body, as pages read it. Fields are
// declared, not parameter properties, so Node runs this module as it is (type stripping).

export class ApiError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(
    status: number,
    message: string,
    body: Record<string, unknown> = {},
  ) {
    super(message);
    this.status = status;
    this.body = body;
  }
}
