import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import {
  NOT_STARTED,
  NOT_STARTED_RETRY_S,
  readyOrRefused,
  StartOnce,
  type StartPlan,
  type Startable,
} from "../src/container-start";

/**
 * A Container as the platform behaves: `running` only once `start()` has been called (or, with
 * `lag`, a while after), and a second `start()` refused while it runs.
 */
class FakeContainer implements Startable<string> {
  #running = false;
  starts = 0;
  intercepts = 0;
  constructor(private readonly lag = 0) {}
  get running(): boolean {
    return this.#running;
  }
  async interceptOutboundHttp(): Promise<void> {
    this.intercepts++;
    await tick();
  }
  start(_options?: ContainerStartupOptions): void {
    if (this.#running || this.starts > 0)
      throw new Error(
        "start() cannot be called on a container that is already running",
      );
    this.starts++;
    if (this.lag === 0) this.#running = true;
    else setTimeout(() => (this.#running = true), this.lag);
  }
  async setInactivityTimeout(): Promise<void> {}
  /** It slept or crashed: the next start is allowed. */
  exit(): void {
    this.#running = false;
    this.starts = 0;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 1));

function plan(c: FakeContainer, healthy = true): StartPlan<string> {
  return {
    name: "Engine",
    host: "egress.internal",
    egress: () => "egress",
    // Deriving the keys yields, as engineInbound's crypto does.
    options: async () => {
      await tick();
      return { enableInternet: false };
    },
    idleMs: 1000,
    healthy: async () => healthy && c.running,
    tries: 20,
    waitMs: 1,
  };
}

describe("a Container's start (container-start.ts)", () => {
  it("starts once when a receive races the prewarm that is starting it", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    const prewarm = starts.ready(c, plan(c));
    await tick(); // the prewarm is inside its start, before start(): not running yet
    expect(c.running).toBe(false);
    const receive = starts.ready(c, plan(c));
    await expect(Promise.all([prewarm, receive])).resolves.toBeDefined();
    expect(c.starts).toBe(1);
    expect(c.intercepts).toBe(1);
  });

  it("takes many calls at once as one start", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    await Promise.all(
      Array.from({ length: 8 }, () => starts.ready(c, plan(c))),
    );
    expect(c.starts).toBe(1);
  });

  it("starts again once the Container it started is gone", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    await starts.ready(c, plan(c));
    c.exit();
    await starts.ready(c, plan(c));
    expect(c.starts).toBe(1);
    expect(c.intercepts).toBe(2);
  });

  it("takes a Container that reports running late as started, not starting it twice", async () => {
    const c = new FakeContainer(30);
    const starts = new StartOnce();
    await Promise.all([starts.ready(c, plan(c)), starts.ready(c, plan(c))]);
    expect(c.starts).toBe(1);
  });

  it("refuses when it never answers, and the next call tries again", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    await expect(starts.ready(c, plan(c, false))).rejects.toThrow(
      "Engine: container did not become healthy",
    );
    await expect(starts.ready(c, plan(c))).resolves.toBeUndefined();
  });
});

describe("readyOrRefused", () => {
  it("a start the platform refuses is a 503 with Retry-After, and the next call starts again", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    let refuse = true;
    const refusing: Startable<string> = {
      get running() {
        return c.running;
      },
      interceptOutboundHttp: () => c.interceptOutboundHttp(),
      start: (o) => {
        if (refuse) throw new Error("account container limit reached");
        c.start(o);
      },
      setInactivityTimeout: () => c.setInactivityTimeout(),
    };
    const res = await readyOrRefused(starts, refusing, plan(c));
    expect(res?.status).toBe(503);
    expect(res?.headers.get("retry-after")).toBe(String(NOT_STARTED_RETRY_S));
    expect(res?.headers.get(NOT_STARTED)).toBe("1");
    expect(await res?.text()).toContain("account container limit reached");
    expect(c.starts).toBe(0);
    refuse = false;
    expect(await readyOrRefused(starts, refusing, plan(c))).toBeUndefined();
    expect(c.starts).toBe(1);
  });

  it("a container that never answers is a 503 after its tries, not a hang", async () => {
    const c = new FakeContainer();
    const res = await readyOrRefused(new StartOnce(), c, plan(c, false));
    expect(res?.status).toBe(503);
    expect(res?.headers.get(NOT_STARTED)).toBe("1");
  });
});
