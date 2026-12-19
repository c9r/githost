// JobDomain: one CI job's Container, and that job's alone, named `<repoId>-<jobId>` (program
// projects/platform/notebooks/what-runs.md). The job is root in there if it likes, so what it can
// find in there is what it was given: its own files, its own secrets, its own token. What its reports
// are trusted by isn't among them: JobEgress adds that to each call on its way out (runner-egress.ts).
//
//   POST /job      the job, whole (crates/runner one.rs JobReq, less its report token)
//     202 {handed}   taken: its Container is starting, or (handed) its runner has it
//     409            the job is over here, and never starts again
//     422            its runner refused it for good: why
//     503            this githost has no runner
//   POST /cancel   the job may run its `always()` steps and then ends: its runner is told, if it has it
//   POST /stop     the job is over: its Container is destroyed, whatever still runs in it
//
// A start is answered before it's made, so a slow one never holds up the repository's queue. The job,
// its secrets in it, is held in memory until its runner has it, and is never stored: an object that
// restarts meanwhile has lost it, and repo, hearing no report, sends it again. The runner takes the
// same job twice as one, so nothing runs twice. A Container whose runner had the job is never started
// again and never given another, a re-run of the same one included: that's another job.
//
// What ends it: repo's stop, when the job is over. Failing that, its runner not being heard for
// RUNNER_IDLE_MS, since githost takes no call for a job that's over. Failing that, the alarm, at
// JOB_LIMIT_MS.
//
// Where no Container runs (local development, tests), the native runner at RUNNER_URL stands in. It
// calls githost itself, so it's given the job's report claims to call with.
import type { Container, Fetcher } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import * as AgentKeys from "./agent-keys.ts";
import type { EngineEnv } from "./cloudflare.ts";
import type * as Plan from "./plan.ts";
import {
  readyOrRefused,
  resumeContainer,
  StartOnce,
  type StartPlan,
} from "./container-start.ts";
import { exitWhy, lostHeard, lostReport } from "./job-exit.ts";
import { mintReportClaims } from "./report-claims.ts";
import { HEALTH_WAITS_MS } from "./routes.ts";
import { type EgressJob, RUNNER_EGRESS_HOST } from "./runner-egress.ts";
import {
  DEFAULT_INSTANCE,
  JOB_LIMIT_MS,
  RUNNER_IDLE_MS,
  instanceOf,
  jobStart,
  runnerSecret,
} from "./runner-start.ts";
import { meterRows } from "@githost/lib/row-meter";

/** Where the runner listens inside its Container (crates/runner's Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
/** How long the runner may take to answer: it takes a job or a cancel at once, and works after. */
const SEND_MS = 60_000;
/** The runner's answers that mean never. 409: this Container has had its one job, and it wasn't this one. */
const FINAL_STATUSES: ReadonlySet<number> = new Set([
  400, 404, 405, 409, 413, 415, 422,
]);
/** How long an object remembers that its job is over, past any call still on its way to it. */
const FORGET_MS = 60 * 60_000;
/** What a Container's runner is given where its credential would be. */
const PLACEHOLDER = "githost adds this job's credential to each call";

/** repo's seal on a job (routes.ts JOB_ROUTES). */
const JOB = { iss: ["repo"], purpose: "runner.job" } as const;

/** Where the job stands here, in the object's storage: absent until its runner has it. */
const STATE = "state";
/** This object's name, kept with its job for a start the runtime gives none. */
const NAME = "name";
type State =
  /** `size`: the Container's, for what its end says. */
  | { readonly kind: "handed"; readonly size: Plan.Instance }
  | { readonly kind: "refused"; readonly why: string }
  | { readonly kind: "over" };

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Of a start's keys, the variables that make programs trust the key door; the stand-ins go in `secrets`. */
function trustOf(keys: AgentKeys.AgentKeys): Record<string, string> {
  return Object.fromEntries(
    Object.entries(keys.env).filter(([name]) =>
      Object.hasOwn(AgentKeys.TRUST_ENV, name),
    ),
  );
}

/**
 * The job's secrets with a stand-in for each of its saved keys. A workflow secret of the same name wins:
 * repo's pump leaves such a key out (and says so in `shadowed`), and it's kept out here too.
 */
function withStandIns(
  secrets: unknown,
  keys: AgentKeys.AgentKeys,
): Record<string, unknown> {
  const own: Record<string, unknown> = isRecord(secrets) ? { ...secrets } : {};
  for (const [name, standIn] of Object.entries(keys.env))
    if (!Object.hasOwn(AgentKeys.TRUST_ENV, name) && !Object.hasOwn(own, name))
      own[name] = standIn;
  return own;
}

export class JobDomain extends DurableObject<EngineEnv> {
  private readonly starts = new StartOnce();
  /** Whether a start is under way: a job sent again meanwhile is the same one. */
  private starting = false;
  /** Why the Container ended, where that came before its runner was known to have the job. */
  private ended: string | undefined;

  constructor(ctx: JobDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    noteUnnamed("Job", ctx.id);
    // Its image isn't compared: a job ends on the runner it started on.
    void ctx.blockConcurrencyWhile(async () => {
      await resumeContainer(ctx.container, RUNNER_IDLE_MS);
      // An object started again while its job runs watches it again: the last one's watch went with it.
      const state = this.state();
      if (ctx.container?.running === true && state?.kind === "handed")
        this.watch(ctx.container, state.size);
    });
  }

  /** githost accepted a call of the job's, so it's working: this request is what keeps its Container. */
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
    if (path !== "/job" && path !== "/cancel" && path !== "/stop")
      throw new HttpError({ status: 404, message: "Not found" });
    if (req.method !== "POST")
      throw new HttpError({ status: 405, message: "POST only" });
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    requireService(await getAuthClaims(req, { keys, self: "engine" }), JOB);
    if (path === "/job") return await this.take(await req.json());
    return path === "/cancel" ? await this.cancel() : await this.stop();
  }

  /** At the limit, whatever still runs is stopped; an hour after the end, nothing is kept. */
  override async alarm(): Promise<void> {
    if (this.state()?.kind === "over") {
      await this.destroy();
      await this.ctx.storage.deleteAll();
    } else await this.stop();
  }

  /** The job this object is for: its own name says. */
  private job(): EgressJob {
    const m = /^([1-9]\d{0,15})-([1-9]\d{0,15})$/.exec(
      this.ctx.id.name ?? this.ctx.storage.kv.get<string>(NAME) ?? "",
    );
    if (m === null)
      throw new HttpError({
        status: 500,
        message: "JobDomain is reached by <repoId>-<jobId> (getByName)",
      });
    return { repoId: Number(m[1]), jobId: Number(m[2]) };
  }

  private state(): State | undefined {
    return this.ctx.storage.kv.get<State>(STATE);
  }

  private async take(body: unknown): Promise<Response> {
    const { ctx, env } = this;
    const name = isRecord(body)
      ? String(body["repoId"]) + "-" + String(body["jobId"])
      : "";
    if (
      !isRecord(body) ||
      typeof body["repoId"] !== "string" ||
      typeof body["jobId"] !== "number" ||
      !isNamed(env.JobDomain, ctx.id, name)
    )
      throw new HttpError({
        status: 400,
        message: "A job {repoId, jobId, …}, this object's own",
      });
    const state = this.state();
    switch (state?.kind) {
      case "over":
        return Response.json({ message: "The job is over" }, { status: 409 });
      case "refused":
        return Response.json({ message: state.why }, { status: 422 });
      case "handed":
        return Response.json({ handed: true }, { status: 202 });
      case undefined:
        break;
    }
    if (
      env.RUNNER_SECRET === "" ||
      (ctx.container === undefined && env.RUNNER_URL === "")
    )
      throw new HttpError({
        status: 503,
        type: "no-runner",
        message: "No runner is configured (RUNNER_SECRET, RUNNER_URL)",
      });
    if (!this.starting) {
      this.starting = true;
      ctx.storage.kv.put(NAME, name);
      // Counted from when it was first asked for: a start that's made again buys no more time.
      if ((await ctx.storage.getAlarm()) === null)
        await ctx.storage.setAlarm(Date.now() + JOB_LIMIT_MS);
      ctx.waitUntil(
        this.handOver(body).finally(() => {
          this.starting = false;
        }),
      );
    }
    return Response.json({ handed: false }, { status: 202 });
  }

  /** Start the Container and give its runner the job. What fails here is tried again when repo next asks. */
  private async handOver(body: Record<string, unknown>): Promise<void> {
    const { kv } = this.ctx.storage;
    try {
      const keys = await this.keysOf(body);
      const instance = instanceOf(body["instance"]);
      const size = instance ?? DEFAULT_INSTANCE;
      await this.ready(keys, instance);
      if (this.ctx.container !== undefined)
        this.watch(this.ctx.container, size);
      // Stopped while it started: it's given nothing.
      if (this.state() === undefined) {
        const { keys: _listed, instance: _size, ...job } = body;
        const res = await this.send("/job", {
          ...job,
          secrets: withStandIns(body["secrets"], keys),
          reportToken: await this.reportToken(),
        });
        if (res.ok) {
          await res.body?.cancel();
          if (this.state() === undefined) {
            kv.put(STATE, { kind: "handed", size } satisfies State);
            // It took the job, and its Container ended before its answer was noted here.
            if (this.ended !== undefined) await this.lost(this.ended);
          }
        } else {
          const text = (await res.text()).slice(0, 200).trim();
          const why =
            "The runner answered " +
            String(res.status) +
            (text === "" ? "" : ": " + text);
          if (!FINAL_STATUSES.has(res.status)) throw new Error(why);
          if (this.state() === undefined)
            kv.put(STATE, { kind: "refused", why });
        }
      }
    } catch (e) {
      console.error(`job ${this.ctx.id.name ?? ""}: ${messageOf(e)}`);
    }
    const state = this.state();
    if (state?.kind === "over" || state?.kind === "refused")
      await this.destroy();
  }

  /** The runner learns of a cancel from its next report's answer too: this is only sooner. */
  private async cancel(): Promise<Response> {
    const { container } = this.ctx;
    const there = container === undefined || container.running;
    if (this.state()?.kind !== "handed" || !there)
      return Response.json({ told: false }, { status: 202 });
    const { repoId, jobId } = this.job();
    const res = await this.send("/cancel", { repoId: String(repoId), jobId });
    await res.body?.cancel();
    return Response.json({ told: res.ok }, { status: 202 });
  }

  private async stop(): Promise<Response> {
    const { storage } = this.ctx;
    const was = this.state();
    storage.kv.put(STATE, { kind: "over" } satisfies State);
    await storage.setAlarm(Date.now() + FORGET_MS);
    if (this.ctx.container !== undefined) await this.destroy();
    else if (was?.kind === "handed") {
      // The native runner outlives its jobs: it can only be asked to end this one.
      const { repoId, jobId } = this.job();
      const res = await this.send("/cancel", { repoId: String(repoId), jobId });
      await res.body?.cancel();
    }
    return Response.json({}, { status: 200 });
  }

  /** Nothing in it goes on: SIGKILL to all of it, whoever started it. */
  private async destroy(): Promise<void> {
    const { container } = this.ctx;
    this.starts.forget();
    if (container?.running === true) await container.destroy();
  }

  /**
   * Whatever ends the Container while its runner has the job (out of memory, the runner dying, the
   * platform stopping it) is said on the job at once, with the exit code, rather than the job going
   * silent until repo's pump gives up on it 15 minutes later. A job that's over isn't touched: its
   * end is repo's stop, and githost refuses a report for a job that's over anyway.
   */
  private watch(container: Container, size: Plan.Instance): void {
    this.ended = undefined;
    this.ctx.waitUntil(
      container.monitor().then(
        () => this.lost(exitWhy(0, undefined, size)),
        (e: unknown) => {
          const code: unknown = Reflect.get(Object(e), "exitCode");
          return this.lost(
            exitWhy(
              typeof code === "number" ? code : undefined,
              messageOf(e),
              size,
            ),
          );
        },
      ),
    );
  }

  /** The job's Container ended under it: the job ends failed, saying why, as its runner would have. */
  private async lost(why: string): Promise<void> {
    if (this.state()?.kind !== "handed") {
      this.ended = why;
      return;
    }
    const job = this.job();
    try {
      const res = await fetch(
        this.env.RUNNER_GATEWAY.replace(/\/+$/, "") +
          "/api/runner/ci/jobs/" +
          String(job.repoId) +
          "/" +
          String(job.jobId),
        {
          method: "POST",
          headers: {
            authorization:
              "Bearer " + (await mintReportClaims(this.env.SERVICE_KEYS, job)),
            "content-type": "application/json",
          },
          body: JSON.stringify(lostReport(why, Date.now())),
          signal: AbortSignal.timeout(SEND_MS),
        },
      );
      const heard = lostHeard(
        res.status,
        res.ok ? "" : (await res.text()).slice(0, 200),
      );
      if (res.ok) await res.body?.cancel();
      // Its runner reported the end and exited before repo's stop came: nothing was lost.
      if (heard === "over") return;
      console.error(
        `job ${this.door()}: ${why}` +
          (heard === "said"
            ? ""
            : ` (its end went unsaid: ${String(res.status)})`),
      );
    } catch (e) {
      console.error(
        `job ${this.door()}: ${why} (its end went unsaid: ${messageOf(e)})`,
      );
    }
  }

  /** What the runner calls home with: in a Container nothing, the claims for the job outside one. */
  private async reportToken(): Promise<string> {
    return this.ctx.container === undefined
      ? await mintReportClaims(this.env.SERVICE_KEYS, this.job(), JOB_LIMIT_MS)
      : PLACEHOLDER;
  }

  /**
   * The job's saved keys (repo's ci pump chose them: those its workflow names, none for a fork's run): a
   * stand-in for each, and the hosts the key door answers. None where no Container runs, since nothing
   * would stand between the native runner and the internet, or without KEYS_PRIVATE_KEYS.
   */
  private async keysOf(
    body: Record<string, unknown>,
  ): Promise<AgentKeys.AgentKeys> {
    const listed = body["keys"];
    const opens = this.env.KEYS_PRIVATE_KEYS;
    if (
      this.ctx.container === undefined ||
      opens === undefined ||
      opens.trim() === "" ||
      !Array.isArray(listed) ||
      listed.length === 0
    )
      return { env: {}, hosts: new Map() };
    try {
      return await AgentKeys.keysFor(
        opens,
        { kind: "job", ...this.job() },
        AgentKeys.listedKeys(listed),
        AgentKeys.answeredElsewhere([
          this.env.RUNNER_GATEWAY,
          this.env.CLAUDE_API,
        ]),
      );
    } catch (e) {
      console.error(
        `job ${this.ctx.id.name ?? ""}: started without keys: ${messageOf(e)}`,
      );
      return { env: {}, hosts: new Map() };
    }
  }

  /** The Container up and answering. The native runner is taken to be. */
  private async ready(
    keys: AgentKeys.AgentKeys,
    instance: Plan.Instance | undefined,
  ): Promise<void> {
    const { container } = this.ctx;
    if (container !== undefined)
      await readyOrRefused(
        this.starts,
        container,
        this.plan(container, keys, instance),
      );
  }

  /** One call to the runner, which is up. */
  private async send(path: string, body: unknown): Promise<Response> {
    const { container } = this.ctx;
    const secret = this.env.RUNNER_SECRET;
    const init = {
      method: "POST",
      headers: {
        "x-githost-secret":
          container === undefined
            ? secret
            : await runnerSecret(secret, this.door()),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_MS),
    };
    return container === undefined
      ? await fetch(this.env.RUNNER_URL.replace(/\/+$/, "") + path, init)
      : await container.getTcpPort(PORT).fetch("http://runner" + path, init);
  }

  /** Whose door secret it is: this job's. */
  private door(): string {
    const { repoId, jobId } = this.job();
    return `${String(repoId)}-${String(jobId)}`;
  }

  /** On the internet, as on GitHub; its calls home through JobEgress, which knows the job from here. */
  private plan(
    container: Container,
    keys: AgentKeys.AgentKeys,
    instance: Plan.Instance | undefined,
  ): StartPlan<Fetcher> {
    return {
      name: "JobDomain",
      out: {
        hosts: [RUNNER_EGRESS_HOST],
        egress: () => {
          const egress: unknown = Reflect.get(this.ctx.exports, "JobEgress");
          const fetcher: unknown =
            typeof egress === "function"
              ? Reflect.apply(egress, undefined, [
                  { props: { job: this.job() } },
                ])
              : egress;
          if (!isFetcher(fetcher))
            throw new Error("JobDomain: no JobEgress in ctx.exports");
          return fetcher;
        },
      },
      internet: true,
      options: async () => {
        // Before the start, so no call goes out before its host is the key door's.
        for (const [host, standIns] of keys.hosts)
          await container.interceptOutboundHttps(
            host,
            AgentKeys.keyDoor(this.ctx.exports, {
              caller: { kind: "job", ...this.job() },
              host,
              standIns,
            }),
          );
        return await jobStart({
          image: container.images["runner"],
          secret: this.env.RUNNER_SECRET,
          door: this.door(),
          instance,
          env: trustOf(keys),
        });
      },
      idleMs: RUNNER_IDLE_MS,
      healthy: async () =>
        (await container.getTcpPort(PORT).fetch("http://runner/health")).ok,
      waitsMs: HEALTH_WAITS_MS,
    };
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(JobDomain);
