import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import {
  NOT_STARTED_RETRY_S,
  readyOrRefused,
  resumeContainer,
  StartOnce,
  startContainer,
  startWatched,
  type StartPlan,
  type Startable,
} from "../src/container-start.ts";

/**
 * A Container as the platform behaves: `running` only once `start()` has been called (or, with
 * `lag`, only after it has been asked `lag` times since: counted, not timed, so a loaded machine
 * can't make it late), and a second `start()` refused while it runs.
 */
class FakeContainer implements Startable<string> {
  #running = false;
  #asked = 0;
  starts = 0;
  intercepts = 0;
  options: ContainerStartupOptions | undefined;
  readonly lag: number;
  constructor(lag = 0) {
    this.lag = lag;
  }
  get running(): boolean {
    if (!this.#running && this.starts > 0 && ++this.#asked > this.lag)
      this.#running = true;
    return this.#running;
  }
  async interceptOutboundHttp(): Promise<void> {
    this.intercepts++;
    await tick();
  }
  start(options?: ContainerStartupOptions): void {
    this.options = options;
    if (this.#running || this.starts > 0)
      throw new Error(
        "start() cannot be called on a container that is already running",
      );
    this.starts++;
    this.#asked = 0;
    if (this.lag === 0) this.#running = true;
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
    out: { hosts: ["egress.internal"], egress: () => "egress" },
    internet: false,
    // Deriving the keys yields, as engineInbound's crypto does.
    options: async () => {
      await tick();
      return { instance: "basic" };
    },
    idleMs: 1000,
    healthy: async () => healthy && c.running,
    waitsMs: Array.from({ length: 20 }, () => 1),
  };
}

/** A Container running `image` since before its object, which then asks this of it. */
function outlived(image: string | null, fails = false) {
  const asked: number[] = [];
  return {
    asked,
    running: image !== null,
    setInactivityTimeout: async (ms: number) => {
      if (fails) throw new Error("gone");
      asked.push(ms);
      await tick();
    },
    inspect: async () => {
      await tick();
      return image === null ? null : { image };
    },
  };
}

void describe("a Container's egress (startContainer)", () => {
  void it("is made once a start, for every host, and never for a Container already running", async () => {
    const c = new FakeContainer();
    let made = 0;
    const twoHosts: StartPlan<string> = {
      ...plan(c),
      // As ContainerDomain's: each one made is a fresh boot id, so making it again for a running Container would
      // give the same start a second id.
      out: {
        hosts: ["gateway.internal", "login.internal"],
        egress: () => "boot-" + String(++made),
      },
    };
    await startContainer(c, twoHosts);
    assert.equal(made, 1);
    assert.equal(c.intercepts, 2);
    // The object rebuilt (a deploy, an eviction) while its Container runs: nothing is made again.
    await startContainer(c, twoHosts);
    assert.equal(made, 1);
    assert.equal(c.intercepts, 2);
    // Its next start, after it slept: a new one.
    c.exit();
    await startContainer(c, twoHosts);
    assert.equal(made, 2);
  });
});

void describe("a Container watched from its start (startWatched)", () => {
  const REFUSED = "The container has not been started";
  /** One whose timeout is refused right after its start, as the platform does for one that isn't up. */
  class Refusing extends FakeContainer {
    override async setInactivityTimeout(): Promise<void> {
      await tick();
      throw new Error(REFUSED);
    }
  }
  const never = new Promise<string>(() => {});

  void it("is recorded once it's started, before its timeout is set", async () => {
    const c = new FakeContainer();
    const said: string[] = [];
    c.setInactivityTimeout = async () => {
      said.push("timeout");
      await tick();
    };
    const up = await startWatched(
      c,
      { ...plan(c), healthy: null },
      () => {
        said.push("started");
        return never;
      },
      5,
    );
    assert.deepEqual(up, { up: true });
    assert.deepEqual(said, ["started", "timeout"]);
  });

  void it("says why it didn't come up, from its monitor", async () => {
    const c = new Refusing();
    const up = await startWatched(
      c,
      { ...plan(c), healthy: null },
      async () => {
        await tick();
        c.exit();
        return "no such image";
      },
      1000,
    );
    assert.deepEqual(up, { up: false, why: `${REFUSED}; no such image` });
  });

  void it("isn't up when nothing says why and it isn't running, and is when it runs", async () => {
    const gone = new Refusing();
    assert.deepEqual(
      await startWatched(
        gone,
        { ...plan(gone), healthy: null },
        () => {
          gone.exit();
          return never;
        },
        5,
      ),
      { up: false, why: REFUSED },
    );
    const runs = new Refusing();
    assert.deepEqual(
      await startWatched(
        runs,
        { ...plan(runs), healthy: null },
        () => never,
        5,
      ),
      { up: true, refused: REFUSED },
    );
  });

  void it("isn't recorded when it was never started", async () => {
    const c = new FakeContainer();
    c.start = () => {
      throw new TypeError("no image");
    };
    let recorded = false;
    const up = await startWatched(
      c,
      { ...plan(c), healthy: null },
      () => {
        recorded = true;
        return never;
      },
      5,
    );
    assert.deepEqual(up, { up: false, why: "no image" });
    assert.equal(recorded, false);
  });
});

void describe("a Container taken up again (resumeContainer)", () => {
  void it("has its timeout set again, which a restarted object doesn't have", async () => {
    const c = outlived("engine@1");
    assert.deepEqual(await resumeContainer(c, 1000), { stale: false });
    assert.deepEqual(c.asked, [1000]);
  });

  void it("is stale only when it runs another image than this deploy's", async () => {
    const stale = async (runs: string): Promise<boolean> =>
      (await resumeContainer(outlived(runs), 1000, "engine@2")).stale;
    assert.equal(await stale("engine@1"), true);
    assert.equal(await stale("engine@2"), false);
    assert.equal(await stale(""), false, "still starting");
  });

  void it("leaves the object serving when there's none, or it can't be asked", async () => {
    const none = outlived(null);
    assert.deepEqual(await resumeContainer(none, 1000, "engine@2"), {
      stale: false,
    });
    assert.deepEqual(none.asked, []);
    assert.deepEqual(await resumeContainer(undefined, 1000), { stale: false });
    assert.deepEqual(
      await resumeContainer(outlived("engine@1", true), 1000, "engine@2"),
      { stale: false },
    );
  });

  void it("leaves the object serving when the Container never answers", async () => {
    const hangs = {
      ...outlived("engine@1"),
      inspect: () => new Promise<never>(() => undefined),
    };
    assert.deepEqual(await resumeContainer(hangs, 1000, "engine@2", 10), {
      stale: false,
    });
  });
});

void describe("a Container's start (container-start.ts)", () => {
  void it("starts with the internet only when its plan says so, its calls out intercepted either way", async () => {
    for (const internet of [false, true]) {
      const c = new FakeContainer();
      await readyOrRefused(new StartOnce(), c, { ...plan(c), internet });
      assert.deepEqual(c.options, {
        instance: "basic",
        enableInternet: internet,
      });
      assert.equal(c.intercepts, 1);
    }
  });

  void it("answers a start that never becomes healthy with 503 and Retry-After, not a bare 500", async () => {
    const c = new FakeContainer();
    let thrown: unknown;
    try {
      await readyOrRefused(new StartOnce(), c, plan(c, false));
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown instanceof HttpError);
    const res = toHttpErrorResponse(thrown);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), String(NOT_STARTED_RETRY_S));
    assert.match(await res.text(), /couldn't start/);
    // A healthy one answers nothing: the call goes on.
    const up = new FakeContainer();
    assert.equal(
      await readyOrRefused(new StartOnce(), up, plan(up)),
      undefined,
    );
  });

  void it("starts once when a receive races the prewarm that is starting it", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    const prewarm = starts.ready(c, plan(c));
    await tick(); // the prewarm is inside its start, before start(): not running yet
    assert.equal(c.running, false);
    const receive = starts.ready(c, plan(c));
    await Promise.all([prewarm, receive]);
    assert.equal(c.starts, 1);
    assert.equal(c.intercepts, 1);
  });

  void it("takes many calls at once as one start", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    await Promise.all(
      Array.from({ length: 8 }, () => starts.ready(c, plan(c))),
    );
    assert.equal(c.starts, 1);
  });

  void it("starts again once the Container it started is gone", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    await starts.ready(c, plan(c));
    c.exit();
    await starts.ready(c, plan(c));
    assert.equal(c.starts, 1);
    assert.equal(c.intercepts, 2);
  });

  void it("takes a Container that reports running late as started, not starting it twice", async () => {
    const c = new FakeContainer(5);
    const starts = new StartOnce();
    await Promise.all([starts.ready(c, plan(c)), starts.ready(c, plan(c))]);
    assert.equal(c.starts, 1);
  });

  void it("refuses when it never answers, and the next call tries again", async () => {
    const c = new FakeContainer();
    const starts = new StartOnce();
    await assert.rejects(starts.ready(c, plan(c, false)), {
      message: "Engine: container did not become healthy",
    });
    await starts.ready(c, plan(c));
  });
});
