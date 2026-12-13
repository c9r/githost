// Prewarm on intent (src/prewarm.ts): one engine request per repository per minute per isolate,
// never awaited by the caller, and counted against the request's budget like any engine call.
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../src/budget";
import { envWith } from "./env-with";
import { prewarm } from "../src/prewarm";

/** An ENGINE namespace that records which instance each request went to, and its path. */
function fakeEngine() {
  const calls: string[] = [];
  const ns: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(req: Request): Promise<Response> };
  } = {
    idFromName: (n) => n,
    get: (id) => ({
      fetch: async (req) => {
        calls.push(`${String(id)} ${req.method} ${new URL(req.url).pathname}`);
        return new Response(null, { status: 204 });
      },
    }),
  };
  return {
    calls,
    env: envWith({
      ENGINE: ns,
      ENGINE_URL: "http://engine",
      INTERNAL_SECRET: "s",
    }),
  };
}

const USER = { type: "User" } as const;

describe("prewarm", () => {
  it("never warms for an anonymous caller (crawlers of public repositories)", async () => {
    const { calls, env } = fakeEngine();
    prewarm(
      budgeted(env, new Budget(16, true), { ENGINE: "durable-object" }),
      "r9000",
      { type: "Anonymous" },
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([]);
  });

  it("sends one warm request to the repository's engine, then none within the minute", async () => {
    const { calls, env } = fakeEngine();
    const b = new Budget(16, true);
    const e = budgeted(env, b, { ENGINE: "durable-object" });
    prewarm(e, "r9001", USER);
    prewarm(e, "r9001", USER);
    prewarm(e, "r9002", USER);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      "r9001 POST /repos/r9001/warm",
      "r9002 POST /repos/r9002/warm",
    ]);
    expect(b.used).toBe(2);
  });

  it("never throws into the caller, even past the request's budget", async () => {
    const { calls, env } = fakeEngine();
    const e = budgeted(env, new Budget(0, true), { ENGINE: "durable-object" });
    expect(() => prewarm(e, "r9003", USER)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([]);
  });
});
