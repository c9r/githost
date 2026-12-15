// Reaching the runner (crates/runner): `POST /dispatch`, `POST /cancel`, one subrequest each.
//
// Locally the runner is a native process at RUNNER_URL (scripts/serve.ts passes it in).
// In production it is the RUNNER Container binding: one container per dispatch (the `Runner`
// Durable Object, named by the dispatch id), so a run's jobs share one machine and nothing is
// shared between dispatches. Its only way out is http://gateway.internal, routed to RunnerEgress:
// the gateway's /internal/ci routes (state and logs, /internal/ci/git for the checkout), served
// with this Worker's bindings. Modelled on container.ts (the engine).
//
// The runner never holds INTERNAL_SECRET (ci/dispatchtoken.ts): each dispatch carries a token for
// that dispatch alone, and the runner's own door takes a derived secret.

import type { Container, Fetcher } from "@cloudflare/workers-types";
import { readyOrRefused, StartOnce, type StartPlan } from "../container-start";
import { CEILINGS } from "../ceilings";
import {
  budgetEntryPoints,
  CountedDurableObject,
  CountedEntrypoint,
} from "../counted";
import { loopbackFetcher } from "../loopback";
import type { Env } from "../env";
import { internal } from "../internal";
import { accountStubByLogin } from "../env";
import { plansOn } from "../plans/plans-config";
import { runnerIdleMs } from "../plans/plans-config";
import { gitLine } from "../plans/plans-refusal";
import type { Dispatch } from "./store";
import {
  isDispatchToken,
  mintDispatchToken,
  runnerSecret,
} from "./dispatchtoken";
import { repoDoName, splitRepo } from "./names";

/** Where the runner listens inside its container (its Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
export const RUNNER_EGRESS_HOST = "gateway.internal";
/** 1 vCPU, 6 GiB, 12 GB disk: a workspace, a toolchain cache, and the job's own processes. */
const INSTANCE = "standard-2";

export class RunnerUnavailable extends Error {}

/**
 * How long a runner call may take before it counts as unreachable. A runner answers a dispatch
 * at once (it registers the run and works after). One that accepts and never answers would
 * otherwise hold the call, and whatever awaits it, for as long as the connection stays open.
 * Timed out, a dispatch stays pending for the alarm's retry, with the same dispatch id, which
 * the runner's registration dedupes; a container still starting goes on starting meanwhile
 * (`Runner.fetch` keeps its start), so the retry finds it up.
 *
 * A request (workflow_dispatch, a re-run, a cancel) waits SEND_IN_REQUEST_MS: it answers as
 * GitHub does whether or not a runner took the run, so it never waits long for one. The alarm
 * waits SEND_IN_ALARM_MS, long enough for a container's start (`Runner.start` allows 30 s).
 */
export const SEND_IN_REQUEST_MS = 10_000;
export const SEND_IN_ALARM_MS = 60_000;

/** `p`, or RunnerUnavailable once `ms` has passed. */
async function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new RunnerUnavailable(`${what}: no answer in ${ms / 1000} s`),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One subrequest to the runner for `dispatchId` (its container in production), answered within `waitMs`. */
export async function runnerFetch(
  env: Env,
  dispatchId: string,
  path: "/dispatch" | "/cancel",
  body: unknown,
  waitMs: number,
): Promise<Response> {
  // A container serves one dispatch and takes that dispatch's own secret; a native runner, the one.
  const secret = await runnerSecret(
    env,
    env.RunnerDomain !== undefined ? dispatchId : undefined,
  );
  const init: RequestInit = {
    method: "POST",
    headers: {
      "x-githost-secret": secret,
      "x-githost-dispatch": dispatchId,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  };
  if (env.RunnerDomain !== undefined)
    return bounded(
      env.RunnerDomain.get(env.RunnerDomain.idFromName(dispatchId)).fetch(
        new Request(`http://runner${path}`, init),
      ),
      waitMs,
      "the runner's container",
    );
  const runnerUrl = env.RUNNER_URL;
  if (runnerUrl === undefined || runnerUrl === "")
    throw new RunnerUnavailable("no runner is configured (RUNNER_URL)");
  try {
    // A signal, which closes the connection as well.
    return await fetch(`${runnerUrl.replace(/\/+$/, "")}${path}`, {
      ...init,
      signal: AbortSignal.timeout(waitMs),
    });
  } catch (e) {
    throw new RunnerUnavailable(
      (e as Error).name === "TimeoutError"
        ? `the runner: no answer in ${waitMs / 1000} s`
        : `runner unreachable: ${(e as Error).message}`,
    );
  }
}

/** A final refusal (never retried): what it says, the check run's title, and its context. */
export interface Refusal {
  refused: string;
  title?: string | undefined;
  context?: string | undefined;
}

/**
 * Runner answers that mean "never": the dispatch itself is wrong for this runner (an event it
 * doesn't handle, a body it can't read, one too big). Retrying those only hides them behind a
 * queued run for hours; anything else (unreachable, 5xx, 429, a wrong secret) is retried.
 */
const FINAL_STATUSES = new Set([400, 404, 405, 413, 415, 422]);

/**
 * Send a dispatch: undefined when the runner took it, else why not (unreachable, a passing refusal),
 * or a `Refusal` that is final, not retried: the owner's plan refuses it (CI minutes used
 * up; src/plans), or the runner answered one of FINAL_STATUSES. The plan check is one call to
 * the owner's Account DO, only with PLANS set.
 */
export async function trySend(
  env: Env,
  d: Dispatch,
  waitMs: number,
  origin?: string,
): Promise<string | undefined | Refusal> {
  if (plansOn(env)) {
    const slash = d.repo.indexOf("/");
    const r = await accountStubByLogin(
      env,
      slash < 0 ? d.repo : d.repo.slice(0, slash),
    ).admitCompute();
    if (r !== null)
      return {
        refused: gitLine(
          r,
          origin ?? env.PUBLIC_ORIGIN?.replace(/\/+$/, "") ?? "",
        ),
      };
  }
  try {
    const res = await runnerFetch(
      env,
      d.dispatchId,
      "/dispatch",
      await withToken(env, d),
      waitMs,
    );
    const text = res.ok ? "" : (await res.text()).slice(0, 200);
    if (res.ok) await res.body?.cancel();
    if (res.ok) return undefined;
    const why = `the runner answered ${res.status}${text !== "" ? `: ${text}` : ""}`;
    return FINAL_STATUSES.has(res.status)
      ? {
          refused: `The runner refused this ${d.event} run, so it will not start: ${why}. Nothing retries it; re-run it once the runner is fixed.`,
          title: "Not started: the runner refused it",
          context: "githost/ci",
        }
      : why;
  } catch (e) {
    return (e as Error).message;
  }
}

/** The dispatch as the runner gets it: with its token, the runner's only key to /internal/ci for it. */
async function withToken(
  env: Env,
  d: Dispatch,
): Promise<Dispatch & { token: string }> {
  const r = splitRepo(d.repo);
  const doName = r !== undefined ? repoDoName(r.owner, r.name) : undefined;
  const token =
    doName !== undefined
      ? await mintDispatchToken(env, doName, d.dispatchId)
      : undefined;
  return { ...d, token: token ?? "" };
}

/** Best effort: the runner also learns of a cancel from its next callback's reply. */
export async function cancelRun(
  env: Env,
  dispatchId: string,
  runId: number,
): Promise<void> {
  try {
    const res = await runnerFetch(
      env,
      dispatchId,
      "/cancel",
      { runId },
      SEND_IN_REQUEST_MS,
    );
    await res.body?.cancel();
  } catch {
    // the callback reply carries it
  }
}

export class Runner extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.Runner);
  }

  private readonly starts = new StartOnce();

  private container(): Container {
    const c = this.ctx.container;
    if (c === undefined)
      throw new Error(
        "Runner: no container (this class only runs with a containers config)",
      );
    return c;
  }

  /** `dispatchId`: the one dispatch this container serves (it's named by it; runnerFetch says which). */
  private plan(dispatchId: string): StartPlan<Fetcher> {
    const c = this.container();
    return {
      name: "Runner",
      host: RUNNER_EGRESS_HOST,
      egress: () => loopbackFetcher(this.ctx.exports, "RunnerEgress", "Runner"),
      options: async () => {
        const image = c.images.runner;
        return {
          ...(image !== undefined ? { image } : {}),
          instance: INSTANCE,
          enableInternet: false,
          // Never INTERNAL_SECRET: the runner's door takes the derived secret, its calls carry tokens.
          env: {
            GITHOST_RUNNER_SECRET: await runnerSecret(this.env, dispatchId),
            GITHOST_GATEWAY: `http://${RUNNER_EGRESS_HOST}`,
          },
        };
      },
      // A runner with nothing to do sleeps; a dispatch is one run, so this is its tail (RUNNER_IDLE_MS).
      idleMs: runnerIdleMs(this.env),
      healthy: async () =>
        (await c.getTcpPort(PORT).fetch("http://runner/health")).ok,
      tries: 300,
      waitMs: 100,
    };
  }

  /**
   * The one dispatch this container serves: its own name (idFromName(dispatchId)) where the
   * runtime gives it, else runnerFetch's header. Never empty, and the two never disagree, so no
   * two containers share a door secret.
   */
  private dispatchOf(req: Request): string {
    const named = this.ctx.id.name;
    const said = req.headers.get("x-githost-dispatch");
    const d = named ?? said;
    if (d === null || d === "")
      throw new Error(
        "Runner: no dispatch id (neither the object's name nor x-githost-dispatch)",
      );
    if (named !== undefined && said !== null && named !== said)
      throw new Error(
        "Runner: x-githost-dispatch isn't this container's dispatch",
      );
    return d;
  }

  override async fetch(req: Request): Promise<Response> {
    // One start, however many calls arrive while the runner comes up (container-start.ts). A start
    // the platform refuses is a 503, which trySend retries: the run stays queued.
    const refused = await readyOrRefused(
      this.starts,
      this.container(),
      this.plan(this.dispatchOf(req)),
    );
    if (refused !== undefined) return refused;
    return this.container().getTcpPort(PORT).fetch(req);
  }
}

/**
 * The runner container's egress: the gateway's /internal/ci routes, with this Worker's bindings,
 * for requests carrying a dispatch token (internal() scopes them). Nothing else: not the engine's
 * R2 door, and not INTERNAL_SECRET, which no runner has.
 */
export class RunnerEgress extends CountedEntrypoint<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.RunnerEgress);
  }

  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (
      !url.pathname.startsWith("/internal/ci/") ||
      !isDispatchToken(req.headers.get("x-githost-secret"))
    )
      return new Response("forbidden\n", { status: 403 });
    return internal(req, this.env, url);
  }
}
