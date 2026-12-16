// What a logged failure says up front, so a log line names the answer without its stack: an HTTP
// error's status, type and message (an error's own log omits them), else the error's message.
import { HttpError } from "@githost/lib/http-error";

function failureOf(error: unknown): string {
  if (error instanceof HttpError)
    return (
      String(error.status) +
      (error.type === undefined ? "" : " " + error.type) +
      ": " +
      error.message
    );
  return error instanceof Error ? error.message : String(error);
}

export { failureOf };
