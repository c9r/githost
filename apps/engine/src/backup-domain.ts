// BackupDomain: the instance's scheduled backup, one Container at a time, named "instance" (docs/selfhost/
// backup.md, "Scheduled backups"). EngineService's cron asks it to `run` once a day. It starts the backup
// Container (scripts/backup.Dockerfile, scripts/backup-scheduled.ts), which exports the whole instance
// through BackupEgress and uploads it to the backup bucket, writing its index.json entry last. It holds
// no credential at all: the bucket is BackupEgress's binding, and its calls to githost carry a seal
// BackupEgress makes for each, so nothing that reads the instance is ever in there (the selfhost rule:
// no site-admin token in a container, at any stage).
//
// It also keeps the instance's line for a site administrator (api's GET /api/admin/instance, program#393):
// the newest run that verified, in counts, and the last deploy the deploying tool recorded.
//
// What ends a run: the script's own exit. Failing that, its not being heard for IDLE_MS, since
// BackupEgress says so for each call githost accepts. Failing that, the alarm, at RUN_LIMIT_MS. A
// deploy doesn't: this object restarts and takes its Container up again, on the image it started with.
// A Container that never came up is recorded with the reason, and the alarm tries again (START_RETRY_MS).
// What a run came to is in the bucket (index.json, written only for an upload that verified) and in
// the Worker's logs; `last` keeps the latest here too, with the report its Container sent at the end
// (`report`, through BackupEgress), which names repositories and so is read only by a site
// administrator, through api's GET /api/admin/backup and EngineService's /backup (`status`). They
// start a run the same way, with `run`, which may pass over the schedule (`force`) but never over a
// run that's going.
//
// Where no Container runs (local development, tests) there is nothing to start: the script runs as a
// process of its own there (docs/selfhost/backup.md), and `run` says so.
import type {
  Container,
  ContainerStartupOptions,
  Fetcher,
} from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import type {
  BackupReport,
  BackupReportBody,
  BackupRun,
  BackupStarted,
  BackupStatus,
  InstanceBackup,
  InstanceDeploy,
  InstanceDeployBody,
} from "@githost/lib/backup-run";
import { endedByReport, verifiedAfter } from "@githost/lib/backup-run";
import { BACKUP_EGRESS_HOST } from "./backup-egress.ts";
import {
  backupStart,
  notDue,
  START_RETRY_MS,
  START_TRIES,
} from "./backup-start.ts";
import type { EngineEnv } from "./cloudflare.ts";
import {
  resumeContainer,
  startWatched,
  type StartPlan,
} from "./container-start.ts";
import { meterRows } from "@githost/lib/row-meter";
import { RESTORE_OBJECT } from "./restore-domain.ts";

/** The one object: an instance has one backup at a time. */
const BACKUP_OBJECT = "instance";
/** How long the Container may go unheard (no githost call accepted) before it's stopped: an upload to the bucket is the longest such stretch. */
const IDLE_MS = 60 * 60_000;
/** The longest a run may take, whatever it's doing. */
const RUN_LIMIT_MS = 6 * 60 * 60_000;
/** The latest run, in the object's storage. */
const LAST = "last";
/** The latest run's report, in the object's storage: kept only for the run it came in. */
const REPORT = "report";
/** The newest run whose upload verified, in counts: kept past later runs that didn't (instance()). */
const VERIFIED = "verified";
/** The last deploy the deploying tool recorded (deployed()). */
const DEPLOY = "deploy";
type Run = BackupRun;
type Started = BackupStarted;

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export class BackupDomain extends DurableObject<EngineEnv> {
  /**
   * A start under way: set before run's first await, so a cron tick and an administrator's start at
   * the same moment can't both pass `container.running` and both record a run (rev-eng).
   */
  private starting = false;
  /** Whether this object has set its Container's inactivity timeout, which a restart forgets (heard). */
  private held = false;

  constructor(ctx: BackupDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await resumeContainer(ctx.container, IDLE_MS);
      if (ctx.container?.running === true) void this.watch(ctx.container);
    });
  }

  /**
   * githost accepted a call of the backup's, so it's working: this request is what keeps its Container,
   * for the inactivity timeout, set here when the start or the constructor may not have managed to.
   */
  async heard(): Promise<void> {
    if (this.held || this.ctx.container?.running !== true) return;
    await this.ctx.container.setInactivityTimeout(IDLE_MS);
    this.held = true;
  }

  /** The latest run: ended as its report says, when it's over and this object wasn't there to see it. */
  last(): Run | null {
    const { kv } = this.ctx.storage;
    const run = kv.get<Run>(LAST);
    if (run === undefined) return null;
    if (this.ctx.container?.running === true) return run;
    return endedByReport(run, kv.get<BackupReport>(REPORT) ?? null);
  }

  /** Whether a run is going, the latest, and the report it sent, for a site administrator (EngineService /backup). */
  status(): BackupStatus {
    const last = this.last();
    const report = this.ctx.storage.kv.get<BackupReport>(REPORT);
    return {
      running: this.ctx.container?.running === true,
      last,
      report:
        report !== undefined && last !== null && report.at >= last.startedAt
          ? report
          : null,
    };
  }

  /** The running Container's report of what it did (BackupEgress POST /report): kept with its run. */
  report(body: BackupReportBody): void {
    if (this.ctx.container?.running !== true) return;
    const { kv } = this.ctx.storage;
    const at = Date.now();
    kv.put(REPORT, { ...body, at } satisfies BackupReport);
    const kept = kv.get<InstanceBackup>(VERIFIED) ?? null;
    const verified = verifiedAfter(kept, body, at);
    if (verified !== null && verified !== kept) kv.put(VERIFIED, verified);
  }

  /** The backup's and the deploy's part of the instance's line (api's GET /api/admin/instance), in counts only. */
  instance(): {
    backup: InstanceBackup | null;
    running: boolean;
    deploy: InstanceDeploy | null;
  } {
    const { kv } = this.ctx.storage;
    return {
      backup: kv.get<InstanceBackup>(VERIFIED) ?? null,
      running: this.ctx.container?.running === true,
      deploy: kv.get<InstanceDeploy>(DEPLOY) ?? null,
    };
  }

  /** A deploy, as the deploying tool tells it (api's POST /api/admin/instance/deploy): the latest replaces the last. */
  deployed(body: InstanceDeployBody): InstanceDeploy {
    const deploy = { ...body, at: Date.now() } satisfies InstanceDeploy;
    this.ctx.storage.kv.put(DEPLOY, deploy);
    return deploy;
  }

  /**
   * Start a backup unless one runs. The cron asks without `force`, and a run starts only when it's
   * due (notDue); an administrator may pass over that, never over a run that's going, so two never
   * export at once.
   */
  async run(force = false): Promise<Started> {
    const { ctx } = this;
    const container = ctx.container;
    if (container === undefined)
      return {
        started: false,
        why: "no Container runs here: run scripts/backup-scheduled.ts itself",
      };
    if (container.running || this.starting)
      return { started: false, why: "a backup is running" };
    const start = backupStart(this.env, container.images["backup"]);
    if ("why" in start) {
      console.error(`backup: not started: ${start.why}`);
      return { started: false, why: start.why };
    }
    const why = force ? null : notDue(this.last(), Date.now(), start.sha);
    if (why !== null) return { started: false, why };
    this.starting = true;
    // A backup taken halfway through a restore is of neither: the schedule waits for it.
    let restoring: boolean;
    try {
      restoring =
        (await this.env.RestoreDomain.getByName(RESTORE_OBJECT).sealFor()) !==
        null;
    } catch (e) {
      this.starting = false;
      throw e;
    }
    if (restoring) {
      this.starting = false;
      return { started: false, why: "a restore is running" };
    }
    this.held = false;
    const last = this.last();
    const before = last?.sha === start.sha ? last.ended?.unstarted : undefined;
    const run: Run = { startedAt: Date.now(), sha: start.sha };
    let up: Awaited<ReturnType<typeof startWatched>>;
    try {
      up = await startWatched(container, this.plan(start.options), () => {
        ctx.storage.kv.put(LAST, run);
        ctx.storage.kv.delete(REPORT);
        void ctx.storage.setAlarm(Date.now() + RUN_LIMIT_MS);
        return this.watch(container);
      });
    } finally {
      this.starting = false;
    }
    if (!up.up) {
      const at = Date.now();
      const unstarted = {
        tries: (before?.tries ?? 0) + 1,
        first: before?.first ?? up.why,
      };
      ctx.storage.kv.put(LAST, {
        ...run,
        ended: { at, ok: false, why: `not started: ${up.why}`, unstarted },
      } satisfies Run);
      // Either way the alarm is this try's: none is left from a run's time limit (`started` set one).
      const soon = unstarted.tries < START_TRIES;
      if (soon) await ctx.storage.setAlarm(at + START_RETRY_MS);
      else await ctx.storage.deleteAlarm();
      console.error(
        `backup: not started: ${up.why}; try ${String(unstarted.tries)}, the next ${soon ? `in ${String(START_RETRY_MS / 60_000)} min` : "at the hourly tick"}${unstarted.first === up.why ? "" : `; the first said: ${unstarted.first}`}`,
      );
      return { started: false, why: up.why };
    }
    if (up.refused === undefined) this.held = true;
    else
      console.warn(
        `backup: its Container runs, though its inactivity timeout was refused: ${up.refused}`,
      );
    console.log(`backup: started on ${start.sha}`);
    return { started: true, sha: start.sha };
  }

  /** At the limit, whatever still runs is stopped; after a start that failed, the next try. */
  override async alarm(): Promise<void> {
    const container = this.ctx.container;
    if (container?.running === true) {
      this.ended(
        false,
        `still running after ${String(RUN_LIMIT_MS / 3_600_000)} h: stopped`,
      );
      await container.destroy("the backup's time limit");
    } else if (this.last()?.ended?.unstarted !== undefined) await this.run();
  }

  /** Record how the run ends, when this object is still here to see it; answers how. */
  private watch(container: Container): Promise<string> {
    const end = (ok: boolean, why: string): string => {
      this.ended(ok, why);
      return why;
    };
    const ended = container.monitor().then(
      () => end(true, "exited 0"),
      (e: unknown) => {
        const code: unknown = Reflect.get(Object(e), "exitCode");
        return end(
          false,
          typeof code === "number" ? `exited ${String(code)}` : messageOf(e),
        );
      },
    );
    this.ctx.waitUntil(ended);
    return ended;
  }

  private ended(ok: boolean, why: string): void {
    const { kv } = this.ctx.storage;
    const run = kv.get<Run>(LAST);
    if (run === undefined || run.ended !== undefined) return;
    kv.put(LAST, { ...run, ended: { at: Date.now(), ok, why } } satisfies Run);
    (ok ? console.log : console.error)(
      `backup: ${ok ? "done" : "failed"} (${why})`,
    );
  }

  /** On the internet, for the bucket; its calls to githost through BackupEgress. Ready once started: it listens on nothing. */
  private plan(options: ContainerStartupOptions): StartPlan<Fetcher> {
    return {
      name: "BackupDomain",
      out: {
        hosts: [BACKUP_EGRESS_HOST],
        egress: () => {
          const egress: unknown = Reflect.get(this.ctx.exports, "BackupEgress");
          const fetcher: unknown =
            typeof egress === "function"
              ? Reflect.apply(egress, undefined, [{ props: { run: true } }])
              : egress;
          if (!isFetcher(fetcher))
            throw new Error("BackupDomain: no BackupEgress in ctx.exports");
          return fetcher;
        },
      },
      internet: true,
      options: () => Promise.resolve(options),
      idleMs: IDLE_MS,
      healthy: null,
      waitsMs: [],
    };
  }
}

export type { Run, Started };
// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(BackupDomain, ["heard", "report", "run"]);

export { BACKUP_OBJECT };
