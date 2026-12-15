// One runner's queue (program projects/runner/notebooks/server.md): a Durable Object per runner,
// by `idFromName(runner id)`. It holds the runner, the jobs githost asks of it, and its view of
// the sessions on it. The runner takes a job (a long-poll held here, as the Inbox holds an
// agent's take_delivery), acks it, says when a session sleeps or wakes, and reports what it holds
// to reconcile: one call each. Named for what it holds: `Runner` is the CI container's
// (src/ci/runner.ts).
//
// The sessions' moves go on to each agent's Account DO, the record of what is, through an outbox:
// the call that made them tells up to TELL_INLINE at once, so a start's answer reaches the agent's
// page in the same request; the alarm tells the rest, TELL_PER_ALARM a turn, retrying on failure.
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { isUnbuilt, markBuilt, startGuarded } from "../construct";
import { CEILINGS } from "../ceilings";
import { budgetEntryPoints, CountedDurableObject } from "../counted";
import { type Env, accountStubByLogin } from "../env";
import { alarmBy } from "../retention";
import { applyAspectMigrations } from "../migrate";
import * as Q from "./runner-queue-sql";
import {
  type Job,
  type JobResult,
  type JobSpec,
  type QueueSession,
  type Report,
  type ReportAnswer,
  WAIT_MAX_S,
} from "./runners";

/** Moves told on the call that made them; the rest wait for the alarm. */
export const TELL_INLINE = 2;
/** Moves told per alarm turn: one Account DO call each. */
export const TELL_PER_ALARM = 8;

export class RunnerQueue extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    // Explicit construction (src/construct.ts): a runner's queue is made by init.
    budgetEntryPoints(this, CEILINGS.RunnerQueue, {
      constructs: ["construct", "init"],
    });
  }

  private sql: SqlStorage;
  /** Takes waiting for a job (in this instance's memory: a waiting call keeps it). */
  private waiters = new Set<() => void>();
  /** The tell running now, if any: tells run one at a time (serially). */
  private readonly tells: { telling: Promise<void> | null } = { telling: null };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    if (startGuarded(this, ctx.storage))
      applyAspectMigrations(ctx.storage, Q.migrations);
  }

  /** Construct this DO (src/construct.ts): its schema, once. init starts with it. */
  construct(): void {
    if (!isUnbuilt(this)) return;
    applyAspectMigrations(this.ctx.storage, Q.migrations);
    markBuilt(this);
  }

  /** Set up this runner (its owner's Account DO registered it); false if it exists already. */
  init(r: Omit<Q.RunnerInfo, "revokedAt" | "seenAt" | "diskFree">): boolean {
    this.construct();
    return Q.initRunner(this.sql, r);
  }

  /** The runner, its live sessions, its folders and its newest jobs: its owner's page. */
  view(jobs = 20): {
    runner: Q.RunnerInfo;
    sessions: QueueSession[];
    folders: { agent: string; bytes: number; at: number }[];
    jobs: Q.StoredJob[];
    /** Done jobs at or before this (ms) may be gone: retention keeps KEEP_DONE. */
    jobsPrunedBefore: number | undefined;
  } | null {
    const runner = Q.runner(this.sql);
    if (runner === undefined) return null;
    return {
      runner,
      sessions: Q.liveSessions(this.sql),
      folders: Q.folders(this.sql),
      jobs: Q.recentJobs(this.sql, jobs),
      jobsPrunedBefore: Q.jobsPrunedBefore(this.sql),
    };
  }

  /** The runner is removed: it takes nothing more. Its sessions stay as they are, for the record. */
  revoke(): void {
    Q.revokeRunner(this.sql, Date.now());
    this.poke();
  }

  setCapacity(capacity: number): void {
    Q.setCapacity(this.sql, capacity);
    this.poke();
  }

  /** Queue a job (githost's side: start, wake, fresh, stop, retire). */
  enqueue(
    spec: JobSpec,
    agentOwner: string,
  ): { id: string } | { refused: Q.EnqueueRefusal } {
    const out = Q.enqueue(this.sql, spec, Date.now(), agentOwner);
    if ("id" in out) this.poke();
    return out;
  }

  /**
   * The runner's take: the next job, leased, or null after waiting up to `waitS` seconds (≤
   * WAIT_MAX_S) for one to be queued, a lease to lapse or a place to free. No subrequests.
   */
  async take(waitS: number): Promise<{ job: Job | null }> {
    const deadline =
      Date.now() + Math.min(Math.max(waitS, 0), WAIT_MAX_S) * 1000;
    for (;;) {
      const t = Date.now();
      const job = Q.takeJob(this.sql, t);
      if (job !== null) {
        // A wake taken has its session running, and lapsed leases may have failed jobs: tell.
        await this.tell(TELL_INLINE);
        return { job };
      }
      if (t >= deadline || Q.runner(this.sql)?.revokedAt != null)
        return { job: null };
      const lapse = Q.nextLapse(this.sql, t);
      const until = Math.min(deadline, lapse ?? deadline) - t;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.max(until, 0));
        this.waiters.add(wake);
      });
    }
  }

  /** The runner's answer to a job: the job as done, and the sessions it moved; null: no such job. */
  async ack(
    id: string,
    result: JobResult,
  ): Promise<{ job: Q.StoredJob; moved: QueueSession[] } | null> {
    const out = Q.ackJob(this.sql, id, result, Date.now());
    // A session ended or a start failed: a place may have freed.
    if (out !== null && out.moved.length > 0) this.poke();
    await this.tell(TELL_INLINE);
    return out;
  }

  /** The runner says a session went to sleep, or is running again. */
  /** The agent whose session `id` is on this runner (ended ones too, while kept). No calls. */
  sessionAgent(id: string): string | undefined {
    return Q.session(this.sql, id)?.agent;
  }

  async state(
    session: string,
    state: "running" | "asleep",
  ): Promise<{ found: boolean; moved: QueueSession | undefined }> {
    const out = Q.sessionState(this.sql, session, state, Date.now());
    if (out.moved !== undefined) this.poke();
    await this.tell(TELL_INLINE);
    return out;
  }

  /** The runner's reconcile (runner-queue-sql.ts reconcile). */
  async report(
    r: Report,
  ): Promise<{ answer: ReportAnswer; moved: QueueSession[] }> {
    const out = Q.reconcile(this.sql, r, Date.now());
    if (out.moved.length > 0) this.poke();
    await this.tell(TELL_INLINE);
    return out;
  }

  /** The outbox's next page (TELL_PER_ALARM), then again soon while any is left. */
  override async alarm(): Promise<void> {
    await this.tell(TELL_PER_ALARM);
  }

  /**
   * Tell up to `n` moves, one pass at a time. Two passes at once (an alarm's and a request's, or
   * two requests') would each send the rows they read before their first call, so a pass that
   * read a move before another sent a newer one could send it after: the agent's Account would go
   * back to the older state. A pass waits for the one running, then reads the outbox itself.
   */
  private async tell(n: number): Promise<void> {
    await serially(this.tells, () => this.tellPass(n));
  }

  /**
   * Tell up to `n` moves to their agents' Account DOs, in order, one call each. A failure stops
   * the pass (order kept) and the alarm tries again; anything left has the alarm set.
   */
  private async tellPass(n: number): Promise<void> {
    const runner = Q.runner(this.sql);
    if (runner === undefined) return;
    for (const m of Q.untold(this.sql, n)) {
      try {
        await accountStubByLogin(this.env, m.agent).sessionMoved({
          session: m.session,
          runner: runner.id,
          state: m.state,
          why: m.why,
          nativeId: m.nativeId,
          workdir: m.workdir,
          kept: m.kept,
        });
      } catch (e) {
        console.error(
          `runner ${runner.id}: telling ${m.agent} of ${m.session}`,
          e,
        );
        await alarmBy(this.ctx.storage, Date.now() + 5_000);
        return;
      }
      Q.told(this.sql, m.seq);
    }
    if (Q.untold(this.sql, 1).length > 0)
      await alarmBy(this.ctx.storage, Date.now());
  }

  /** Whoever waits for a job looks again. */
  private poke(): void {
    for (const w of [...this.waiters]) w();
  }
}

/**
 * Run `f` once no other run on `holder` is in flight: each caller waits for the one running, then
 * takes its turn (the check and the claim happen with no await between them).
 */
export async function serially(
  holder: { telling: Promise<void> | null },
  f: () => Promise<void>,
): Promise<void> {
  while (holder.telling !== null) await holder.telling.catch(() => undefined);
  const run = f();
  holder.telling = run;
  try {
    await run;
  } finally {
    if (holder.telling === run) holder.telling = null;
  }
}
