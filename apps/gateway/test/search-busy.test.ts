// One index build per repository (crates/engine/src/search.rs IndexFlight). githost.ai,
// 2026-12-15: about 30 builds of one repository's index queued in its engine at once, each holding
// a consumer's call for some 640 s, until the container's connection dropped and all failed. The
// engine now answers a build asked while another runs with 409 at once; the consumer neither
// queues another call behind it nor retries it at once, but comes back after BUSY_RETRY_S.
import { describe, expect, it } from "vitest";
import { BUSY_RETRY_S, consume } from "../src/search/consumer";
import { fakeBatch, fakeMessage } from "./batch";
import { envWith } from "./env-with";

describe("a repository whose index the engine is building already", () => {
  it("is retried after BUSY_RETRY_S, not acked and not retried at once", async () => {
    let engineCalls = 0;
    const tip = "a".repeat(40);
    const e = envWith({
      ENGINE_URL: "http://engine",
      INTERNAL_SECRET: "s",
      REPO: {
        idFromName: () => ({}),
        get: () => ({
          codeManifest: async () => undefined,
          stateFor: async () => ({
            head: "refs/heads/main",
            refs: [{ name: "refs/heads/main", oid: tip, peeled: null }],
            packs: [],
            key: "r-busy",
          }),
        }),
      },
      EngineDomain: {
        idFromName: () => ({}),
        get: () => ({
          fetch: async () => {
            engineCalls++;
            return Response.json(
              { error: "indexing", message: "already running" },
              { status: 409 },
            );
          },
        }),
      },
      SEARCH_INDEX: { send: async () => undefined },
    });
    const m = fakeMessage<unknown>({ repo: "acceptance/busy" });
    await consume(fakeBatch("githost-search", [m]), e);
    expect(engineCalls).toBe(1);
    expect(m.acked).toBe(false);
    expect(m.retried).toEqual({ delaySeconds: BUSY_RETRY_S });
  });
});
