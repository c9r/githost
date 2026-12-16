// RunnerDomain: the CI runner's Container, one per dispatch, named by the dispatch id (the gateway's
// ci/runner.ts Runner, ported). repo hands it a dispatch (POST /dispatch {dispatch, token}, under
// repo's `runner.dispatch` seal) and it starts the Container if need be and passes the dispatch on,
// one call; a cancel the same way. So a run's jobs share one machine and nothing is shared between
// dispatches.
//
// The runner's door takes RUNNER_SECRET as `x-githost-secret` on /dispatch and /cancel (agreed with
// plat-md); a Container's is derived from it for its dispatch alone (runner-start.ts). The runner's
// calls to githost go through RunnerEgress (runner-egress.ts) to RUNNER_GATEWAY's public origin, each
// under the dispatch's own token (repo's dispatch claims), so this Worker binds nothing of the
// platform's. Its jobs have the internet. Where no Container runs (local development, tests), the
// native runner at RUNNER_URL stands in, as ENGINE_URL's engine does.
//
// Answers, as repo's runner port reads them (apps/repo/src/repo/ports.ts runnerPort): 202 when the
// runner took the dispatch, 409 for one this object handed over already; a refusal the runner means
// as final (main's FINAL_STATUSES) passes through with its status; anything else is a 503, which
// repo tries again later.
import type { Container, Fetcher } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import type { EngineEnv } from "./cloudflare.ts";
import {
  readyOrRefused,
  resumeContainer,
  StartOnce,
  type StartPlan,
} from "./container-start.ts";
import { HEALTH_WAITS_MS } from "./routes.ts";
import { RUNNER_EGRESS_HOST } from "./runner-egress.ts";
import { RUNNER_IDLE_MS, runnerSecret, runnerStart } from "./runner-start.ts";

/** Where the runner listens inside its Container (crates/runner's Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
/**
 * How long a call to the runner may take: it answers a dispatch at once (registers the run, works
 * after). One that accepts and never answers would hold this object's call; past it, repo tries the
 * same dispatch again, which the runner dedupes by its id (main's SEND_IN_ALARM_MS).
 */
const SEND_MS = 60_000;
/** Runner answers that mean "never": the dispatch is wrong for this runner (main's FINAL_STATUSES). */
const FINAL_STATUSES: ReadonlySet<number> = new Set([
  400, 404, 405, 413, 415, 422,
]);
/** The flag kept once the runner took this object's dispatch. */
const HANDED = "handed";

/** repo's seal on a dispatch or a cancel (routes.ts RUNNER_ROUTES). */
const DISPATCH = { iss: ["repo"], purpose: "runner.dispatch" } as const;

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class RunnerDomain extends DurableObject<EngineEnv> {
  private readonly starts = new StartOnce();

  constructor(ctx: RunnerDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    // Its image isn't compared: a dispatch ends on the runner it started on.
    void ctx.blockConcurrencyWhile(async () => {
      await resumeContainer(ctx.container, RUNNER_IDLE_MS);
    });
  }

  /** The runner made a call, so it's working: this request is what keeps its Container (RUNNER_IDLE_MS). */
  heard(): void {}

  override async fetch(req: Request): Promise<Response> {
    try {
      return await this.route(req);
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }

  private async route(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path !== "/dispatch" && path !== "/cancel")
      throw new HttpError({ status: 404, message: "Not found" });
    if (req.method !== "POST")
      throw new HttpError({ status: 405, message: "POST only" });
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    requireService(
      await getAuthClaims(req, { keys, self: "engine" }),
      DISPATCH,
    );
    const body: unknown = await req.json();
    if (!isRecord(body))
      throw new HttpError({ status: 400, message: "The body is an object" });
    return path === "/dispatch" ? this.dispatch(body) : this.cancel(body);
  }

  /** This object's dispatch id: its own name, which a dispatch must carry. */
  private dispatchId(): string {
    const name = this.ctx.id.name;
    if (name === undefined || name === "")
      throw new HttpError({
        status: 500,
        message: "RunnerDomain is reached by its dispatch id (getByName)",
      });
    return name;
  }

  private async dispatch(body: Record<string, unknown>): Promise<Response> {
    const { dispatch, token } = body;
    const id = this.dispatchId();
    if (
      !isRecord(dispatch) ||
      dispatch.dispatchId !== id ||
      typeof token !== "string" ||
      token === ""
    )
      throw new HttpError({
        status: 400,
        message: "A dispatch {dispatch, token} for this runner's dispatch id",
      });
    if (this.ctx.storage.kv.get<boolean>(HANDED) === true)
      return Response.json({ dispatchId: id, handed: true }, { status: 409 });
    const res = await this.send("/dispatch", { ...dispatch, token });
    if (res.ok) {
      await res.body?.cancel();
      this.ctx.storage.kv.put(HANDED, true);
      return Response.json({ dispatchId: id }, { status: 202 });
    }
    return this.refusal(res);
  }

  /** Best effort, as main's: the runner also learns of a cancel from its next report's answer. */
  private async cancel(body: Record<string, unknown>): Promise<Response> {
    const { runId } = body;
    if (typeof runId !== "number" || !Number.isSafeInteger(runId))
      throw new HttpError({ status: 400, message: "A cancel names its runId" });
    const res = await this.send("/cancel", { runId });
    if (res.ok) {
      await res.body?.cancel();
      return Response.json({ runId }, { status: 202 });
    }
    return this.refusal(res);
  }

  /** The runner's refusal: a final one with its own status, anything else a 503 to try again. */
  private async refusal(res: Response): Promise<Response> {
    const text = (await res.text()).slice(0, 200).trim();
    const why = `the runner answered ${String(res.status)}${text === "" ? "" : `: ${text}`}`;
    return Response.json(
      { message: why },
      { status: FINAL_STATUSES.has(res.status) ? res.status : 503 },
    );
  }

  /** One call to the runner: its Container, started if need be, or the native one at RUNNER_URL. */
  private async send(path: string, body: unknown): Promise<Response> {
    if (this.env.RUNNER_SECRET === "")
      throw new HttpError({
        status: 503,
        message: "No runner is configured (RUNNER_SECRET)",
      });
    const c = this.ctx.container;
    const init = {
      method: "POST",
      headers: {
        "x-githost-secret":
          c === undefined
            ? this.env.RUNNER_SECRET
            : await runnerSecret(this.env.RUNNER_SECRET, this.dispatchId()),
        "x-githost-dispatch": this.dispatchId(),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_MS),
    };
    try {
      if (c !== undefined) {
        await readyOrRefused(this.starts, c, this.plan(c));
        return await c.getTcpPort(PORT).fetch(`http://runner${path}`, init);
      }
      if (this.env.RUNNER_URL === "")
        throw new HttpError({
          status: 503,
          message: "No runner is configured (RUNNER_URL)",
        });
      return await fetch(this.env.RUNNER_URL.replace(/\/+$/, "") + path, init);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError({
        status: 503,
        type: "runner-unreachable",
        message: `The runner didn't answer: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }

  /** How this dispatch's runner starts: on the internet, its calls to githost through RunnerEgress. */
  private plan(c: Container): StartPlan<Fetcher> {
    return {
      name: "RunnerDomain",
      out: {
        host: RUNNER_EGRESS_HOST,
        // What its image calls githost by: RunnerEgress, with this dispatch in its props.
        egress: () => {
          const egress: unknown = Reflect.get(this.ctx.exports, "RunnerEgress");
          const dispatch = this.ctx.id.name;
          const fetcher: unknown =
            typeof egress === "function"
              ? Reflect.apply(egress, undefined, [{ props: { dispatch } }])
              : egress;
          if (!isFetcher(fetcher))
            throw new Error("RunnerDomain: no RunnerEgress in ctx.exports");
          return fetcher;
        },
      },
      internet: true,
      options: () =>
        runnerStart({
          image: c.images.runner,
          secret: this.env.RUNNER_SECRET,
          dispatch: this.dispatchId(),
          gateway: this.env.RUNNER_GATEWAY,
        }),
      idleMs: RUNNER_IDLE_MS,
      healthy: async () =>
        (await c.getTcpPort(PORT).fetch("http://runner/health")).ok,
      waitsMs: HEALTH_WAITS_MS,
    };
  }
}
