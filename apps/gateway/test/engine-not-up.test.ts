// A gateway whose local engine isn't up (scripts/serve.ts started it before the engine finished
// building, or the engine died): healthz says not ready and why, and git traffic that needs the
// engine gets 503 with Retry-After, never a 500, a 502 or a dropped connection (engine-up.ts).
// The dogfood once answered healthz 200 while every fetch was 500 and every push 502. In unit
// tests nothing answers at ENGINE_URL (vitest.config.ts's outboundService), which is the engine
// that isn't up. That stand-in answers with an error rather than refusing the connection, so a
// push's 503 is checked against a real cold engine instead, in tests/serve/run.ts (check 1b).
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ENGINE_RETRY_AFTER_S,
  engineBusy,
  engineHealth,
  objectBusy,
  objectBusyResponse,
} from "../src/engine-up";

describe("the local engine isn't up", () => {
  it("healthz answers 503, not ready, saying why", async () => {
    const res = await SELF.fetch("http://h/healthz");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(ENGINE_RETRY_AFTER_S));
    const text = await res.text();
    expect(text).toMatch(/^not ready/);
    expect(text).toContain("the engine at");
  });

  it("in production (an EngineDomain binding) healthz doesn't ask the engine", async () => {
    let asked = false;
    const answer = await engineHealth(
      { ENGINE_URL: env.ENGINE_URL, EngineDomain: {} },
      async () => {
        asked = true;
        return new Response("ok");
      },
    );
    expect(answer).toBeNull();
    expect(asked).toBe(false);
  });

  it("an engine that refuses the connection is named as not answering", async () => {
    const answer = await engineHealth(
      { ENGINE_URL: "http://127.0.0.1:9" },
      () => Promise.reject(new TypeError("connect ECONNREFUSED")),
    );
    expect(answer).toContain("isn't answering");
    expect(answer).toContain("ECONNREFUSED");
  });

  it("an engine that answers an error is named with its status", async () => {
    const answer = await engineHealth(
      { ENGINE_URL: "http://engine" },
      async () => new Response("no", { status: 500 }),
    );
    expect(answer).toBe("the engine at http://engine answered 500");
  });

  it("with the engine answering, healthz's check passes", async () => {
    const answer = await engineHealth(
      { ENGINE_URL: "http://engine" },
      async () => new Response("ok"),
    );
    expect(answer).toBeNull();
  });
});

describe("an engine or object that couldn't keep up", () => {
  it("an engine's failure is a 503 with Retry-After and its words, cut short", async () => {
    const res = engineBusy(502, "pack build failed: " + "x".repeat(1000));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(ENGINE_RETRY_AFTER_S));
    const text = await res.text();
    expect(text).toMatch(
      /^githost couldn't serve this just now \(engine 502: pack build failed: x+\)\. Try again in \d+ s\.\n$/,
    );
    expect(text.length).toBeLessThan(420);
  });

  it("a Durable Object's overload or transient failure is busy; any other error isn't", () => {
    const overloaded = Object.assign(
      new Error("Durable Object is overloaded. Too many requests queued."),
      { overloaded: true },
    );
    const transient = Object.assign(new Error("Network connection lost."), {
      retryable: true,
    });
    expect(objectBusy(overloaded)).toBe(true);
    expect(objectBusy(transient)).toBe(true);
    expect(objectBusy(new Error("a bug"))).toBe(false);
    expect(objectBusy("overloaded")).toBe(false);
    const res = objectBusyResponse();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(ENGINE_RETRY_AFTER_S));
  });
});
