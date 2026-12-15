// A Container's start, once however many calls ask for it at the same time (the engine's
// container.ts, the runner's ci/runner.ts).
//
// A start yields before it calls `start()` (the egress to intercept, the keys to derive), and the
// Container doesn't report `running` until then. So a second call arriving meanwhile, such as a
// push right behind the info/refs that started the engine, must wait for the start in flight, not
// begin its own: a second `start()` throws "start() cannot be called on a container that is
// already running", which the push answered as a 502.
import type { ContainerStartupOptions } from "@cloudflare/workers-types";

/** What a start uses of a Container: workers-types' `Container` has all of it. */
export interface Startable<Egress> {
  readonly running: boolean;
  interceptOutboundHttp(addr: string, binding: Egress): Promise<void>;
  start(options?: ContainerStartupOptions): void;
  setInactivityTimeout(durationMs: number): Promise<void>;
}

/** How to start one kind of Container and tell when it's ready. */
export interface StartPlan<Egress> {
  /** For errors: "Engine", "Runner". */
  name: string;
  /** The host its calls out go to, and what answers them. */
  host: string;
  egress: () => Egress;
  /** Its image, instance and environment. */
  options: () => Promise<ContainerStartupOptions>;
  idleMs: number;
  /** Whether it answers yet (its /health); a throw counts as not yet. */
  healthy: () => Promise<boolean>;
  tries: number;
  waitMs: number;
}

/** The platform's refusal of a second `start()`, which means the Container is already started. */
const ALREADY_RUNNING = /already running/i;

/**
 * Start the Container unless it runs, then wait until it answers. Sharing the Container with
 * nothing else, the start is never doubled by this object (StartOnce); a Container already
 * running when `start()` is reached, or refused as already running, is taken as started.
 */
export async function startContainer<Egress>(
  c: Startable<Egress>,
  plan: StartPlan<Egress>,
): Promise<void> {
  // Read afresh each time: the Container's state moves while this awaits.
  const running = (): boolean => c.running;
  if (!running()) {
    await c.interceptOutboundHttp(plan.host, plan.egress());
    const options = await plan.options();
    if (!running()) {
      try {
        c.start(options);
      } catch (e) {
        if (!ALREADY_RUNNING.test(String(e))) throw e;
      }
    }
    await c.setInactivityTimeout(plan.idleMs);
  }
  for (let i = 0; i < plan.tries; i++) {
    try {
      if (await plan.healthy()) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, plan.waitMs));
  }
  throw new Error(`${plan.name}: container did not become healthy`);
}

/** One start in flight, shared by every call that needs the Container meanwhile. */
export class StartOnce {
  #starting: Promise<void> | null = null;
  #up = false;

  /**
   * Resolves once the Container answers. A start that finished, its Container gone since (it
   * slept, crashed or was stopped), starts it again. A start still in flight is never replaced,
   * though the Container doesn't report `running` yet.
   */
  ready<Egress>(c: Startable<Egress>, plan: StartPlan<Egress>): Promise<void> {
    if (this.#up && !c.running) this.forget();
    this.#starting ??= startContainer(c, plan).then(
      () => {
        this.#up = true;
      },
      (e: unknown) => {
        this.#starting = null;
        throw e;
      },
    );
    return this.#starting;
  }

  /** The Container is being stopped: the next call starts it. */
  forget(): void {
    this.#starting = null;
    this.#up = false;
  }
}

/** On the 503 an Engine or Runner object answers when its Container can't start (budget.ts reads it). */
export const NOT_STARTED = "x-githost-not-started";
/** How long a caller is asked to wait after a refused start, in seconds. */
export const NOT_STARTED_RETRY_S = 5;

/**
 * `starts.ready`, or the 503 a refused start answers: the account's Containers are all in use (the
 * `durable_object` scheduling policy has no max_instances; every running instance counts against
 * the account's limit), or this one never became healthy. Retry-After, never a 500 or a hang
 * (projects/platform/notebooks/choke-points.md, the lead's decision on Container limits).
 */
export async function readyOrRefused<Egress>(
  starts: StartOnce,
  c: Startable<Egress>,
  plan: StartPlan<Egress>,
): Promise<Response | undefined> {
  try {
    await starts.ready(c, plan);
    return undefined;
  } catch (e) {
    return new Response(
      `${plan.name}: the container couldn't start (${e instanceof Error ? e.message : String(e)}). Try again shortly.\n`,
      {
        status: 503,
        headers: {
          "retry-after": String(NOT_STARTED_RETRY_S),
          "content-type": "text/plain; charset=utf-8",
          [NOT_STARTED]: "1",
        },
      },
    );
  }
}
