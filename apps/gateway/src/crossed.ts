// Errors a Durable Object may throw, matched as they arrive from a stub. Workers RPC hands the
// caller a new error: its name, message and own fields (a `status`) cross, but its class doesn't, so
// `instanceof` is false for one thrown on the far side
// (developers.cloudflare.com/workers/runtime-apis/rpc/error-handling/, enhanced error serialization,
// on from compatibility date 2026-04-21). Match by name wherever an error may have crossed.

/** An error named `name`, thrown here or in a Durable Object behind a stub. */
export function isNamed(
  e: unknown,
  name: string,
): e is { name: string; message: string } {
  return (
    typeof e === "object" &&
    e !== null &&
    "name" in e &&
    e.name === name &&
    "message" in e &&
    typeof e.message === "string"
  );
}

/** Its HTTP status, when it carries one in 400–599. */
export function statusOf(e: unknown): number | undefined {
  return typeof e === "object" &&
    e !== null &&
    "status" in e &&
    typeof e.status === "number" &&
    Number.isInteger(e.status) &&
    e.status >= 400 &&
    e.status <= 599
    ? e.status
    : undefined;
}
