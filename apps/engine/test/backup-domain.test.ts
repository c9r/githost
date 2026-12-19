// BackupDomain's runs, against a Container that behaves as the platform's does: one that can't come up
// refuses the call after `start()`, and says why only through its monitor. `cloudflare:workers` is stood
// in for, since no Container runs under workerd here.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it, mock } from "node:test";
import type {
  BackupReportBody,
  BackupRun,
  BackupStarted,
  BackupStatus,
} from "@githost/lib/backup-run";
import { START_RETRY_MS, START_TRIES } from "../src/backup-start.ts";

registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "cloudflare:workers"
      ? {
          url: "data:text/javascript,export const tracing = {}; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
          shortCircuit: true,
        }
      : next(specifier, context),
});
/** What's used of the object here: its module's own types are the Workers runtime's, which tests' aren't. */
interface Backup {
  run(force?: boolean): Promise<BackupStarted>;
  alarm(): Promise<void>;
  heard(): Promise<void>;
  report(body: BackupReportBody): void;
  status(): BackupStatus;
}
const module = (await import(
  new URL("../src/backup-domain.ts", import.meta.url).href
)) as { BackupDomain: new (ctx: unknown, env: unknown) => Backup };
const { BackupDomain } = module;

const REFUSED = "The container has not been started";
const SHA = "0123456789ab";

/** A Container whose next start comes up, or fails for `fails`, with `refuses` its timeout refused. */
class FakeContainer {
  running = false;
  fails: string | null = null;
  refuses = false;
  starts = 0;
  timeouts = 0;
  readonly images = { backup: "backup@1" };
  #end = Promise.withResolvers<void>();
  interceptOutboundHttp(): Promise<void> {
    return Promise.resolve();
  }
  start(): void {
    this.starts++;
    this.running = true;
    this.#end = Promise.withResolvers<void>();
    this.#end.promise.catch(() => {});
  }
  setInactivityTimeout(): Promise<void> {
    if (this.fails !== null) {
      this.exit(new Error(this.fails));
      return Promise.reject(new Error(REFUSED));
    }
    if (this.refuses) return Promise.reject(new Error(REFUSED));
    this.timeouts++;
    return Promise.resolve();
  }
  monitor(): Promise<void> {
    return this.#end.promise;
  }
  exit(error?: Error): void {
    this.running = false;
    if (error === undefined) this.#end.resolve();
    else this.#end.reject(error);
  }
}

/** The object on `container`, as a deploy of SHA makes it: its storage and its alarm, kept across restarts. */
function instance(container: FakeContainer) {
  const stored = new Map<string, unknown>();
  const alarm: { at: number | null } = { at: null };
  const ctx = {
    container,
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
    waitUntil: () => {},
    exports: { BackupEgress: { fetch: () => Promise.reject(new Error()) } },
    storage: {
      kv: {
        get: (k: string) => stored.get(k),
        put: (k: string, v: unknown) => stored.set(k, v),
        delete: (k: string) => stored.delete(k),
      },
      setAlarm: (at: number) => {
        alarm.at = at;
        return Promise.resolve();
      },
      deleteAlarm: () => {
        alarm.at = null;
        return Promise.resolve();
      },
    },
  };
  const env = {
    GITHOST_COMMIT: SHA,
    RUNNER_GATEWAY: "https://git.example",
    // No restore runs: the backup's start asks.
    RestoreDomain: {
      getByName: () => ({ sealFor: () => Promise.resolve(null) }),
    },
  };
  const make = (): Backup => new BackupDomain(ctx, env);
  return { alarm, make, last: () => stored.get("last") as BackupRun };
}

void describe("BackupDomain", () => {
  void it("records a start that didn't come up with the platform's reason, and tries again soon, a few times", async () => {
    const c = new FakeContainer();
    const i = instance(c);
    const d = i.make();
    c.fails = "no such image";
    const t0 = Date.now();
    const r = await d.run();
    assert.equal(r.started, false);
    assert.equal(i.last().ended?.why, `not started: ${REFUSED}; no such image`);
    assert.ok((i.alarm.at ?? 0) >= t0 + START_RETRY_MS);
    assert.ok((i.alarm.at ?? 0) < t0 + 2 * START_RETRY_MS);
    // The first reason stays, whatever the later ones say.
    c.fails = "no room";
    for (let n = 1; n < START_TRIES; n++) await d.alarm();
    assert.equal(c.starts, START_TRIES);
    assert.deepEqual(i.last().ended?.unstarted, {
      tries: START_TRIES,
      first: `${REFUSED}; no such image`,
    });
    assert.equal(i.alarm.at, null, "the hourly tick's from here");
    // The tick starts it once it can.
    c.fails = null;
    assert.equal((await d.run()).started, true);
    assert.equal(i.last().ended, undefined);
    assert.match(Reflect.get(await d.run(), "why") as string, /is running/);
  });

  void it("goes on with a Container that came up though its timeout was refused, and sets it at the next call", async () => {
    const c = new FakeContainer();
    c.refuses = true;
    const i = instance(c);
    const d = i.make();
    // Nothing says it ended, for as long as a start waits to hear.
    mock.timers.enable({ apis: ["setTimeout"] });
    const run = d.run();
    for (let n = 0; n < 20; n++) await Promise.resolve();
    mock.timers.tick(60_000);
    const r = await run.finally(() => {
      mock.timers.reset();
    });
    assert.equal(r.started, true);
    assert.equal(c.timeouts, 0);
    c.refuses = false;
    await d.heard();
    await d.heard();
    assert.equal(c.timeouts, 1);
    assert.equal(i.last().ended, undefined);
  });

  void it("takes a running backup up again after a deploy: its timeout set, its end recorded", async () => {
    const c = new FakeContainer();
    const i = instance(c);
    await i.make().run();
    assert.equal(c.timeouts, 1);
    const again = i.make();
    await new Promise((r) => setTimeout(r, 1));
    assert.equal(c.timeouts, 2);
    assert.equal(again.status().running, true);
    c.exit();
    await new Promise((r) => setTimeout(r, 1));
    assert.equal(i.last().ended?.ok, true);
    assert.equal(c.starts, 1);
  });

  void it("takes a run's report for its end when it ended unseen, so a good one isn't made again in 2 hours", async () => {
    const report: BackupReportBody = {
      sha: SHA,
      accounts: 1,
      done: ["o/n"],
      failed: [],
      gone: [],
      damaged: [],
      storeDamaged: [],
      uploaded: "backups/x",
      readback: { verified: 1, repositories: 1, problems: [] },
      stopped: null,
    };
    for (const [sent, ok] of [
      [report, true],
      [{ ...report, failed: [{ what: "o/m", error: "lost" }] }, false],
      [{ ...report, readback: null }, false],
    ] as const) {
      const c = new FakeContainer();
      const i = instance(c);
      const d = i.make();
      await d.run();
      d.report(sent);
      assert.equal(d.status().last?.ended, undefined, "still running");
      // It exits while nothing watches: the object is made again after.
      c.running = false;
      assert.equal(i.make().status().last?.ended?.ok, ok);
    }
    // Without a report there's nothing to go by: its end stays unseen.
    const c = new FakeContainer();
    const d = instance(c).make();
    await d.run();
    c.running = false;
    assert.equal(d.status().last?.ended, undefined);
  });
});
