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
  /** The end reports' bodies. */
  /** What each end told githost, but when it ran (in `ran`). */
  reports: unknown[] = [];
  /** When each end said its container ran. */
  ran: { start: unknown; from: unknown; to: unknown }[] = [];
  /** Each hour's charge while it runs. */
  charged: unknown[] = [];
  work = { open_jobs: 0, sessions: [] as { state: string }[] };
  ends: Record<string, number> = {};
  /** When githostd last reported: "now" while it's alive, as it reports each minute. */
  seen: number | null | "now" = "now";
  /** When githostd last asked for work, as /api/runner says; "seen": the same as `seen`. */
  asked: number | null | "now" | "seen" = "seen";
  spend: unknown = { may: true, ownerId: OF.ownerId, box };
  /** Paths githost doesn't answer. */
  away = new Set<string>();
  /** The owner's account is closed: every call is refused. */
  closed = false;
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
        login: { text: undefined, account: "", publicKeys: "" },
        claudeKeys: keys.shared["CLAUDE_KEYS"] ?? "",
        send: (request) => {
          const { pathname } = new URL(request.url);
          this.calls.push(`${request.method} ${pathname}`);
          if (pathname === "/api/runner/ended")
            void request.json().then((sent: unknown) => {
              const body = new Map<string, unknown>(
                Object.entries(Object(sent) as object),
              );
              const from = body.get("ran_from");
              const to = body.get("ran_to");
              this.ran.push({ start: body.get("ran_start"), from, to });
              body.delete("ran_start");
              body.delete("ran_from");
              body.delete("ran_to");
              const rest = Object.fromEntries(body);
              this.reports.push(rest);
            });
          if (pathname === "/api/runner/ran")
            void request
              .json()
              .then((sent: unknown) => this.charged.push(sent));
          if (this.closed)
            return Promise.resolve(new Response("no", { status: 401 }));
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
                  ? {
                      ...this.work,
                      ends: this.ends,
                      seen_at: this.seen === "now" ? this.now : this.seen,
                      asked_at: ((a) => (a === "now" ? this.now : a))(
                        this.asked === "seen" ? this.seen : this.asked,
                      ),
                    }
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

const ENDED = "POST /api/runner/ended";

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
    // May it spend, and the runner as githost has it, are asked together: either may answer first.
    assert.deepEqual(w.calls.slice(0, 2).toSorted(), [
      "GET /api/runner",
      "POST /api/runner/claude",
    ]);
    assert.deepEqual(w.calls.slice(2), ["GET /v1/models"]);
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

  void it("isn't started once the agent's budget is spent, but to stop or retire it", async () => {
    const w = new World();
    w.ends = { spent_at: 1 };
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "its budget is spent",
    });
    assert.equal(w.starts, 0);
    for (const name of ["stopped_at", "retired_at"]) {
      const finishing = new World();
      finishing.ends = { spent_at: 1, [name]: 2 };
      assert.equal((await finishing.life.boot(OF)).kind, "up", name);
    }
    // No answer is no reason to say it's spent.
    w.away.add("/api/runner");
    assert.equal((await w.life.boot(OF)).kind, "retry");
  });

  void it("gives up starting for an account githost refuses three times in a row, and not for one", async () => {
    const w = new World();
    w.closed = true;
    for (let i = 1; i < Life.REFUSED_CALLS; i++)
      assert.equal((await w.life.boot(OF)).kind, "retry");
    w.closed = false;
    assert.equal((await w.life.boot(OF)).kind, "up");
    w.exit();
    await settle();
    w.closed = true;
    for (let i = 1; i < Life.REFUSED_CALLS; i++)
      assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.match(JSON.stringify(await w.life.boot(OF)), /"refused".*closed/);
    assert.equal(w.starts, 1);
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
    assert.equal(w.calls.at(-1), ENDED);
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
    // And to githost at once, which wakes what it cut off.
    assert.match(
      JSON.stringify(w.reports),
      /"cut":"its container stopped \(.*137/,
    );
  });

  void it("tells the end again until githost hears, and before another starts", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.away.add("/api/runner/ended");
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
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(w.record?.up, false);
  });

  void it("watches a running one again after this object restarts", async () => {
    const w = new World();
    await w.life.boot(OF);
    await w.restart().resume();
    w.exit();
    await settle();
    assert.equal(w.calls.at(-1), ENDED);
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

  void it("is asked down once by a person's codespace stop, and ended if it stays", async () => {
    const w = new World();
    // Nothing up: nothing to stop.
    assert.equal(await w.life.askStop("visit-stopped"), "down");
    assert.equal(w.life.stopping, false);
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    assert.equal(await w.life.askStop("visit-stopped"), "stopping");
    assert.equal(await w.life.askStop("visit-stopped"), "stopping");
    assert.equal(w.life.stopping, true);
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 1]);
    // Told as an end nobody asked for: repo's cutOff wakes a running session, and none ran here.
    assert.deepEqual(w.reports.at(-1), { cut: "its container stopped" });
  });

  void it("isn't asked down by a codespace stop while its agent works", async () => {
    const w = new World();
    w.work = { open_jobs: 1, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    assert.equal(await w.life.askStop("visit-stopped"), "busy");
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    assert.equal(await w.life.askStop("visit-stopped"), "busy");
    assert.deepEqual([w.signals, w.life.stopping], [[], false]);
  });

  void it("cuts, and so wakes, a session started between a codespace stop's check and its end", async () => {
    const w = new World();
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    assert.equal(await w.life.askStop("visit-stopped"), "stopping");
    // A send wakes the agent while githostd saves and exits.
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(typeof Reflect.get(Object(w.reports.at(-1)), "cut"), "string");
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
    assert.equal(w.calls.at(-1), ENDED);
    // githost asked for it, so nothing is woken.
    assert.deepEqual(w.reports.at(-1), {});
    // Its minutes: charged on the hour while it ran, then the rest from there to when it was seen to end.
    assert.equal(w.charged.length, 1);
    const hour = w.charged[0] as { ran_start: number; ran_to: number };
    assert.equal(hour.ran_to - hour.ran_start, Life.CHARGE_MS);
    assert.deepEqual(w.ran.at(-1)?.start, hour.ran_start);
    assert.deepEqual(w.ran.at(-1)?.from, hour.ran_to);
    assert.ok(Number(w.ran.at(-1)?.to) > hour.ran_to);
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
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(w.alarm, null);
  });

  const checks = (ms: number): number => ms / Life.CHECK_MS;
  const working = async (w: World): Promise<void> => {
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    await w.life.boot(OF);
  };

  void it("ends one 30 minutes after its agent's budget is spent, though it's working", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    w.ends = { spent_at: w.now };
    for (let i = 1; i < checks(Life.SPENT_MS); i++) await w.tick();
    assert.deepEqual(w.signals, []);
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    assert.deepEqual(w.reports.at(-1), {});
  });

  void it("ends one whose githostd went silent while the platform says it runs, and its session is woken", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // Everything in it killed, but the platform still says it runs: nothing reports any more.
    w.seen = w.now;
    for (let i = 1; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    await w.tick();
    assert.equal(w.destroyed, 1);
    assert.deepEqual(w.reports.at(-1), {
      cut: "githostd stopped reporting, and its container was ended",
    });
    assert.equal(w.alarm, null);
  });

  void it("counts githostd's silence only from githost's return after an outage", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // githost is away 25 minutes: githostd can't report, and the check can't read.
    w.seen = w.now;
    w.away.add("/api/runner");
    for (let i = 0; i < 25; i++) await w.tick();
    w.away.delete("/api/runner");
    await w.tick();
    assert.equal(w.destroyed, 0);
    // Back, and githostd reports again: it goes on.
    w.seen = "now";
    for (let i = 0; i < 3; i++) await w.tick();
    assert.equal(w.destroyed, 0);
    // Silent while githost hears everyone else: ended SILENT_BUSY_MS after it went quiet.
    w.seen = w.now;
    for (let i = 1; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    await w.tick();
    assert.equal(w.destroyed, 1);
  });

  void it("doesn't end a busy one silent through a deploy's 5-minute gap in githost's answers", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // A changeover: githostd's takes and reports fail, and so does the check's read.
    w.seen = w.now;
    w.away.add("/api/runner");
    for (let i = 0; i < 5; i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.away.delete("/api/runner");
    // githostd's next report comes some way into githost's return, short of SILENT_BUSY_MS.
    for (let i = 1; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.seen = "now";
    for (let i = 0; i < 25; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("ends one still silent SILENT_BUSY_MS after githost came back", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    w.seen = w.now;
    w.away.add("/api/runner");
    for (let i = 0; i < 25; i++) await w.tick();
    w.away.delete("/api/runner");
    // Its first answer starts the count: SILENT_BUSY_MS from there.
    for (let i = 0; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    await w.tick();
    assert.equal(w.destroyed, 1);
  });

  void it("doesn't end a busy one whose reports wait behind a save while it goes on asking for work", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // A session's sleep saves before githostd tells githost: its reports stop, and its takes don't.
    w.seen = w.now;
    w.asked = "now";
    for (let i = 0; i < checks(Life.SILENT_BUSY_MS) + 5; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("doesn't end a busy one whose takes fail through a changeover while the engine's read answers", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // githost's answers to runners fail for five minutes; this object's own read goes on.
    w.seen = w.now;
    for (let i = 0; i < 6; i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.seen = "now";
    for (let i = 0; i < 25; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("ends a busy one in time for the queue to offer its taken wake again", () => {
    // The wake's lease lapses two minutes after its take (the queue's LEASE_MS); its boot ask gives up
    // ten minutes after that (GIVE_UP_MS). The end comes at most a check after SILENT_BUSY_MS.
    assert.ok(Life.SILENT_BUSY_MS + Life.CHECK_MS < 2 * 60_000 + 10 * 60_000);
  });

  void it("waits the long silence for a githostd with no work open, which may be saving on its way out", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // Its session asleep, nothing to take: githostd stops by itself, and saves for minutes.
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    w.seen = w.now;
    for (let i = 0; i < checks(Life.SILENT_BUSY_MS) + 2; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("gives a githostd that hasn't reported yet its restore's time from the start", async () => {
    const w = new World();
    w.seen = null;
    await working(w);
    for (let i = 1; i < checks(Life.SILENT_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.seen = "now";
    for (let i = 0; i < 5; i++) await w.tick();
    assert.deepEqual([w.destroyed, w.signals], [0, []]);
  });

  void it("lets one go on whose agent's budget was added to in time", async () => {
    const w = new World();
    await working(w);
    w.ends = { spent_at: w.now };
    for (let i = 1; i < checks(Life.SPENT_MS); i++) await w.tick();
    w.ends = {};
    for (let i = 0; i < 5; i++) await w.tick();
    assert.deepEqual(w.signals, []);
  });

  void it("ends a revoked agent's at the next check, whether or not it answers", async () => {
    const w = new World();
    await working(w);
    w.ends = { revoked_at: w.now };
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.REVOKED_STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
  });

  void it("ends one whose owner's account is closed, once githost has refused it three times in a row", async () => {
    const w = new World();
    await working(w);
    // A deploy's moment of refusals stops nothing, however often it comes.
    for (let n = 0; n < 3; n++) {
      w.closed = true;
      for (let i = 1; i < Life.REFUSED_CALLS; i++) await w.tick();
      w.closed = false;
      await w.tick();
    }
    assert.deepEqual(w.signals, []);
    w.closed = true;
    for (let i = 0; i < Life.REFUSED_CALLS; i++) await w.tick();
    assert.deepEqual(w.signals, [15]);
    for (let i = 0; i < Life.REVOKED_STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    for (let i = 0; i < Life.REFUSED_CALLS; i++) await w.tick();
    assert.equal(w.record?.up, false);
    assert.equal(w.alarm, null);
  });

  void it("tells an end again that a deploy's moment of refusals hid, so its session is woken", async () => {
    const w = new World();
    await working(w);
    w.closed = true;
    w.exit(new Error("exited with code 137"));
    await settle();
    assert.equal(w.record?.up, true);
    w.closed = false;
    await w.tick();
    assert.match(JSON.stringify(w.reports.at(-1)), /"cut":/);
    assert.equal(w.record.up, false);
  });

  void it("gives a retired or stopped agent's time to finish, counted from its start if that's later", async () => {
    for (const name of ["retired_at", "stopped_at"]) {
      const w = new World();
      w.ends = { [name]: 1, spent_at: 1 };
      await working(w);
      for (let i = 1; i < checks(Life.FINISH_MS); i++) await w.tick();
      assert.deepEqual(w.signals, [], name);
      await w.tick();
      assert.deepEqual(w.signals, [15], name);
    }
  });

  void it("doesn't have one woken that ended when its agent shouldn't be running", async () => {
    for (const name of ["spent_at", "revoked_at", "retired_at", "stopped_at"]) {
      const w = new World();
      await working(w);
      w.ends = { [name]: w.now };
      w.exit(new Error("exited with code 137"));
      await settle();
      assert.deepEqual(w.reports, [{}], name);
      assert.equal(w.record?.up, false);
    }
  });
});
