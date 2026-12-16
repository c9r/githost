// An agent's container's life (container-life.ts), with the container, the clock and githost in the
// test's hands.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys } from "../../../config/keys.ts";
import { boxContext } from "../src/agent-githost.ts";
import * as Life from "../src/container-life.ts";

const keys = makeKeys();
const OF = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
const ring = keys.service.engine ?? "";
const box = await sealBox(
  keys.shared["CLAUDE_PUBLIC_KEYS"] ?? "",
  boxContext(OF.ownerId),
  "sk-ant-not-a-real-key",
);

const MAX_MS = 60 * Life.CHECK_MS;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((ok) => setTimeout(ok, 0));
};

/** One container, one githost, one clock. */
class World {
  running = false;
  starts = 0;
  signals: number[] = [];
  destroyed = 0;
  now = 1_000_000;
  alarm: number | null = null;
  record: Life.Record | undefined;
  /** Why the platform won't start it. */
  refusal: string | null = null;
  /** githost's calls, in order. */
  calls: string[] = [];
  work = { open_jobs: 0, sessions: [] as { state: string }[] };
  spend: unknown = { may: true, ownerId: OF.ownerId, box };
  /** Paths githost doesn't answer. */
  away = new Set<string>();
  /** Anthropic refuses the key. */
  keyRefused = false;
  #exit: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  life = this.restart();

  /** A new object over what's kept, as after a deploy. */
  restart(): Life.ContainerLife {
    this.life = new Life.ContainerLife({
      container: Object.defineProperty(
        {
          running: false,
          signal: (n: number) => {
            this.signals.push(n);
          },
          destroy: () => {
            this.destroyed++;
            this.exit();
            return Promise.resolve();
          },
          monitor: () => this.#exit.promise,
          setInactivityTimeout: () => Promise.resolve(),
        },
        "running",
        { get: () => this.running },
      ),
      start: () => {
        if (this.refusal !== null)
          return Promise.reject(new Error(this.refusal));
        this.starts++;
        this.running = true;
        this.#exit = Promise.withResolvers<void>();
        return Promise.resolve();
      },
      forget: () => undefined,
      read: () => this.record,
      write: (record) => {
        this.record = record;
      },
      alarmAt: (ms) => {
        this.alarm = ms;
        return Promise.resolve();
      },
      now: () => this.now,
      maxMs: MAX_MS,
      githost: {
        origin: "https://githost.example",
        serviceKeys: ring,
        claudeApi: "https://api.anthropic.com",
        claudeToken: { account: "", token: undefined },
        claudeKeys: keys.shared["CLAUDE_KEYS"] ?? "",
        send: (request) => {
          const { pathname } = new URL(request.url);
          this.calls.push(`${request.method} ${pathname}`);
          if (pathname === "/v1/models")
            return Promise.resolve(
              this.keyRefused
                ? Response.json(
                    { type: "error", error: { message: "invalid x-api-key" } },
                    { status: 401 },
                  )
                : Response.json({ data: [] }),
            );
          if (this.away.has(pathname))
            return Promise.resolve(new Response("away", { status: 500 }));
          return Promise.resolve(
            Response.json(
              pathname === "/api/runner/claude"
                ? this.spend
                : pathname === "/api/runner"
                  ? this.work
                  : {},
            ),
          );
        },
      },
    });
    return this.life;
  }

  exit(error?: Error): void {
    this.running = false;
    if (error === undefined) this.#exit.resolve();
    else this.#exit.reject(error);
  }

  /** The alarm goes off, if it's set. */
  async tick(): Promise<void> {
    if (this.alarm === null) return;
    this.now = this.alarm;
    this.alarm = null;
    await this.life.check();
    await settle();
  }
}

const REPORT = "POST /api/runner/report";

void describe("an agent's container", () => {
  void it("starts once for many asks, and not again while it runs", async () => {
    const w = new World();
    const all = await Promise.all([w.life.boot(OF), w.life.boot(OF)]);
    assert.deepEqual(all, [
      { kind: "up", failed: null },
      { kind: "up", failed: null },
    ]);
    await w.life.boot(OF);
    assert.equal(w.starts, 1);
    assert.deepEqual(w.calls, ["POST /api/runner/claude", "GET /v1/models"]);
  });

  void it("isn't started when the agent may not call Claude, and says why", async () => {
    const w = new World();
    w.spend = { may: false, why: "no-key", message: "Give githost a key" };
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "Give githost a key",
    });
    w.away.add("/api/runner/claude");
    assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.equal(w.starts, 0);
  });

  void it("isn't started on a key Anthropic refuses, saying so in its words", async () => {
    const w = new World();
    w.keyRefused = true;
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "Anthropic refused this agent's Claude key: invalid x-api-key",
    });
    assert.equal(w.starts, 0);
    w.keyRefused = false;
    assert.equal((await w.life.boot(OF)).kind, "up");
  });

  void it("says why it couldn't start, and starts when asked again", async () => {
    const w = new World();
    w.refusal = "no instance is free";
    const first = await w.life.boot(OF);
    assert.match(JSON.stringify(first), /"retry".*no instance/);
    w.refusal = null;
    const second = await w.life.boot(OF);
    assert.match(JSON.stringify(second), /"up".*no instance/);
  });

  void it("tells githost when it exits, and the next boot starts another", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.exit();
    await settle();
    assert.equal(w.calls.at(-1), REPORT);
    assert.equal(w.record?.up, false);
    assert.equal(w.alarm, null);
    assert.deepEqual(await w.life.boot(OF), { kind: "up", failed: null });
    assert.equal(w.starts, 2);
  });

  void it("says at the next boot how the last one failed", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.exit(new Error("exited with code 137"));
    await settle();
    const next = await w.life.boot(OF);
    assert.match(String(next.kind === "up" && next.failed), /137/);
  });

  void it("tells the end again until githost hears, and before another starts", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.away.add("/api/runner/report");
    w.exit();
    await settle();
    assert.equal(w.alarm, w.now + Life.TELL_AGAIN_MS);
    assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.equal(w.starts, 1);
    w.away.clear();
    await w.tick();
    assert.equal(w.record?.up, false);
    assert.equal((await w.life.boot(OF)).kind, "up");
    assert.equal(w.starts, 2);
  });

  void it("finds one that ended while this object was away", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.running = false;
    await w.restart().resume();
    await w.tick();
    assert.equal(w.calls.at(-1), REPORT);
    assert.equal(w.record?.up, false);
  });

  void it("watches a running one again after this object restarts", async () => {
    const w = new World();
    await w.life.boot(OF);
    await w.restart().resume();
    w.exit();
    await settle();
    assert.equal(w.calls.at(-1), REPORT);
  });

  void it("keeps one with work, and one githost can't answer for", async () => {
    const w = new World();
    await w.life.boot(OF);
    const enough = Life.IDLE_CHECKS + Life.STOP_CHECKS + 1;
    w.work = { open_jobs: 1, sessions: [] };
    for (let i = 0; i < enough; i++) await w.tick();
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    for (let i = 0; i < enough; i++) await w.tick();
    w.away.add("/api/runner");
    for (let i = 0; i < enough; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[], 0]);
    assert.equal(w.alarm, w.now + Life.CHECK_MS);
  });

  void it("stops one that has run its longest, though it says it's working", async () => {
    const w = new World();
    w.work = { open_jobs: 0, sessions: [{ state: "stopping" }] };
    await w.life.boot(OF);
    for (let i = 0; i < 59; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[], 0]);
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 1]);
    assert.equal(w.calls.at(-1), REPORT);
    // A message wakes it, with its time to itself again.
    assert.equal((await w.life.boot(OF)).kind, "up");
    await w.tick();
    assert.deepEqual([w.signals, w.starts], [[15], 2]);
  });

  void it("asks an idle one to stop, then ends it, and tells githost", async () => {
    const w = new World();
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    for (let i = 0; i < Life.IDLE_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 1]);
    assert.equal(w.calls.at(-1), REPORT);
    assert.equal(w.alarm, null);
  });
});
