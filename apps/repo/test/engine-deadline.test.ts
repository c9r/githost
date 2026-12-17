// The deadline on RepoDomain's calls into the engine's container (repo/engine-deadline.ts): a late
// answer becomes a 503 the caller can retry; one in time passes through, value or failure.
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import { within } from "../src/repo/engine-deadline.ts";

describe("within", () => {
  it("passes an answer in time through", async () => {
    await expect(within("dirs", Promise.resolve(7), 50)).resolves.toBe(7);
  });

  it("passes a failure in time through", async () => {
    await expect(
      within("dirs", Promise.reject(new Error("refused")), 50),
    ).rejects.toThrow("refused");
  });

  it("answers a 503 engine-slow, naming the action, past the deadline", async () => {
    const error = await within(
      "record",
      new Promise<number>(() => undefined),
      20,
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect(
      error instanceof HttpError
        ? {
            status: error.status,
            type: error.type,
            retryAfter: error.retryAfter,
            named: error.message.includes("record"),
          }
        : undefined,
    ).toEqual({
      status: 503,
      type: "engine-slow",
      retryAfter: 30,
      named: true,
    });
  });
});
