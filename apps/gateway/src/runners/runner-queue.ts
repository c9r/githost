// One runner's queue (program projects/runner/notebooks/server.md): a Durable Object per runner,
// by `idFromName(runner id)`. It holds the runner, the jobs githost asks of it, and its view of
// the sessions on it. The runner takes a job (a long-poll held here, as the Inbox holds an
// agent's take_delivery), acks it, says when a session sleeps or wakes, and reports what it holds
// to reconcile: one call each, none of which makes a subrequest. Named for what it holds: `Runner`
// is the CI container's (src/ci/runner.ts).
import { CEILINGS } from "../ceilings";
import { budgetEntryPoints, CountedDurableObject } from "../counted";
import type { Env } from "../env";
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

export class RunnerQueue extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.RunnerQueue);
  }

  private sql: SqlStorage;
  /** Takes waiting for a job (in this instance's memory: a waiting call keeps it). */
  private waiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, Q.migrations);
  }

  /** Set up this runner (its owner's Account DO registered it); false if it exists already. */
  init(r: Omit<Q.RunnerInfo, "revokedAt" | "seenAt" | "diskFree">): boolean {
    return Q.initRunner(this.sql, r);
  }

  /** The runner, its live sessions, its folders and its newest jobs: its owner's page. */
  view(jobs = 20): {
    runner: Q.RunnerInfo;
    sessions: QueueSession[];
    folders: { agent: string; bytes: number; at: number }[];
    jobs: Q.StoredJob[];
  } | null {
    const runner = Q.runner(this.sql);
    if (runner === undefined) return null;
    return {
      runner,
      sessions: Q.liveSessions(this.sql),
      folders: Q.folders(this.sql),
      jobs: Q.recentJobs(this.sql, jobs),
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
  enqueue(spec: JobSpec): { id: string } | { refused: Q.EnqueueRefusal } {
    const out = Q.enqueue(this.sql, spec, Date.now());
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
      if (job !== null) return { job };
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
  ack(
    id: string,
    result: JobResult,
  ): { job: Q.StoredJob; moved: QueueSession[] } | null {
    const out = Q.ackJob(this.sql, id, result, Date.now());
    // A session ended or a start failed: a place may have freed.
    if (out !== null && out.moved.length > 0) this.poke();
    return out;
  }

  /** The runner says a session went to sleep, or is running again. */
  state(
    session: string,
    state: "running" | "asleep",
  ): { found: boolean; moved: QueueSession | undefined } {
    const out = Q.sessionState(this.sql, session, state, Date.now());
    if (out.moved !== undefined) this.poke();
    return out;
  }

  /** The runner's reconcile (runner-queue-sql.ts reconcile). */
  report(r: Report): { answer: ReportAnswer; moved: QueueSession[] } {
    const out = Q.reconcile(this.sql, r, Date.now());
    if (out.moved.length > 0) this.poke();
    return out;
  }

  /** Whoever waits for a job looks again. */
  private poke(): void {
    for (const w of [...this.waiters]) w();
  }
}
