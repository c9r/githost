// RestoreDomain: a site administrator's restore of the instance from a backup in its bucket, one Container
// at a time, named "instance" (docs/selfhost/backup.md, "Restoring"; githost#300). api's POST
// /api/admin/restore asks it to `start`, naming who and which backup. It starts the restore Container
// (scripts/backup.Dockerfile, scripts/restore-run.ts), which reads the backup out of the bucket and
// writes it into githost, both through RestoreEgress: the bucket read-only through the engine's binding,
// githost through api's service binding under a seal made for each call, naming this run and who
// started it (the `instance-restore` claim), which api takes only on the restore's own requests
// (apps/api/src/admin/instance-restore.ts). The Container holds no credential at all.
//
// What it keeps, in its storage: the run (who, which backup, the step it's on, counts), where each
// repository stands (begun with the restore id its object gave, back, or failed), the accounts the run
// made, what the accounts step left for later, and the failures by name. The Container tells it as it
// goes (RestoreEgress POST /progress), and a Container started again asks it where to go on from
// (GET /resume), so a deploy or a lost machine costs one repository's work, not the run.
//
// What ends a run: the Container saying so (`ended` in its progress), then its exit. A Container that
// exits or is lost without saying so is started again, up to MAX_STARTS, and goes on from where it
// was. Failing that, it's not being heard for IDLE_MS; failing that, the alarm at RUN_LIMIT_MS.
//
// api asks `running(id, by)` on every one of the Container's calls: a seal for a run that ended, or
// that someone else started, is worth nothing.
//
// Where no Container runs (local development, tests) there is nothing to start: the script runs as a
// process of its own there (docs/selfhost/backup.md), and `start` records the run and says so, so that
// process's calls are taken as this run's.
import type {
  Container,
  ContainerStartupOptions,
  Fetcher,
} from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import {
  FAILURES_MAX,
  NO_COUNTS,
  type RestoreFailure,
  type RestoreLater,
  type RestoreProgressBody,
  type RestoreRepoState,
  type RestoreResume,
  type RestoreRun,
  type RestoreSource,
  type RestoreStarted,
  type RestoreStatus,
} from "@githost/lib/restore-run";
import { BACKUP_OBJECT } from "./backup-domain.ts";
import { BACKUP_EGRESS_HOST } from "./backup-egress.ts";
import type { EngineEnv } from "./cloudflare.ts";
import type { RestoreSeal } from "./restore-egress.ts";
import {
  resumeContainer,
  startWatched,
  type StartPlan,
} from "./container-start.ts";
import { restoreStart } from "./restore-start.ts";
import { meterRows } from "@githost/lib/row-meter";

/** The one object: an instance has one restore at a time. */
const RESTORE_OBJECT = "instance";
/** How long the Container may go unheard: the longest single bucket read or object upload. */
const IDLE_MS = 60 * 60_000;
/** The longest a run may take, whatever it's doing. githost.ai's 2.5 GB backup is about an hour's work. */
const RUN_LIMIT_MS = 24 * 60 * 60_000;
/** The Container's starts for one run: the first, and those after it stopped without saying it was done. */
const MAX_STARTS = 5;
/** How soon a stopped Container is started again. */
const RESTART_MS = 30_000;

const RUN = "run";
const MADE = "made";
const LATER = "later";
const FAILED = "failed";
const WAS_PUBLIC = "was-public";
const REPO = "repo:";

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export class RestoreDomain extends DurableObject<EngineEnv> {
  private starting = false;
  private held = false;

  constructor(ctx: RestoreDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await resumeContainer(ctx.container, IDLE_MS);
      if (ctx.container?.running === true) void this.watch(ctx.container);
    });
  }

  private run(): RestoreRun | null {
    return this.ctx.storage.kv.get<RestoreRun>(RUN) ?? null;
  }

  /** Whether a run is going: started and not ended (its Container may be between starts). */
  private going(): RestoreRun | null {
    const run = this.run();
    return run !== null && run.ended === undefined ? run : null;
  }

  /**
   * Whether run `id`, started by account `by`, is going: what api asks before it acts on the
   * restore's seal, so one that outlives its run, or names someone else, is worth nothing.
   */
  running(id: string, by: number): boolean {
    const run = this.going();
    return run !== null && run.id === id && run.by.id === by;
  }

  /** The run's id, who started it and the host it reads, for RestoreEgress; null when none is going. */
  sealFor(): RestoreSeal | null {
    const run = this.going();
    return run === null
      ? null
      : { id: run.id, by: run.by.id, host: run.source.host };
  }

  /** A call of the restore's was accepted: it's working (the backup's heard). */
  async heard(): Promise<void> {
    if (this.held || this.ctx.container?.running !== true) return;
    await this.ctx.container.setInactivityTimeout(IDLE_MS);
    this.held = true;
  }

  /** The latest run, and its failures by name, for a site administrator (EngineService /restore). */
  status(): RestoreStatus {
    const { kv } = this.ctx.storage;
    return {
      running: this.going() !== null,
      last: this.run(),
      failed: kv.get<RestoreFailure[]>(FAILED) ?? [],
      wasPublic: kv.get<string[]>(WAS_PUBLIC) ?? [],
    };
  }

  /** Where a Container goes on from (RestoreEgress GET /resume); null when no run is going. */
  resume(): RestoreResume | null {
    const run = this.going();
    if (run === null) return null;
    const { kv } = this.ctx.storage;
    const repos: Record<string, RestoreRepoState> = {};
    for (const [key, state] of kv.list<RestoreRepoState>({ prefix: REPO }))
      repos[key.slice(REPO.length)] = state;
    return {
      run,
      repos,
      made: kv.get<string[]>(MADE) ?? [],
      later: kv.get<RestoreLater>(LATER) ?? null,
    };
  }

  /** What the Container says as it goes (RestoreEgress POST /progress): kept with the run. */
  progress(body: RestoreProgressBody): boolean {
    const run = this.going();
    if (run === null) return false;
    const { kv } = this.ctx.storage;
    for (const [name, state] of Object.entries(body.repos ?? {}))
      kv.put(REPO + name, state);
    if (body.made !== undefined && body.made.length > 0)
      kv.put(MADE, [...(kv.get<string[]>(MADE) ?? []), ...body.made]);
    if (body.later !== undefined) kv.put(LATER, body.later);
    if (body.failed !== undefined && body.failed.length > 0)
      kv.put(
        FAILED,
        [...(kv.get<RestoreFailure[]>(FAILED) ?? []), ...body.failed].slice(
          0,
          FAILURES_MAX,
        ),
      );
    if (body.wasPublic !== undefined) kv.put(WAS_PUBLIC, body.wasPublic);
    const next: RestoreRun = {
      ...run,
      ...(body.step !== undefined ? { step: body.step } : {}),
      ...(body.counts !== undefined ? { counts: body.counts } : {}),
    };
    kv.put(
      RUN,
      body.ended === undefined
        ? next
        : ({
            ...next,
            ended: { at: Date.now(), ...body.ended },
          } satisfies RestoreRun),
    );
    if (body.ended !== undefined)
      (body.ended.ok ? console.log : console.error)(
        `restore: ${body.ended.ok ? "done" : "ended"} after ${String(run.starts)} start(s)`,
      );
    return true;
  }

  /**
   * Start a restore of `source` for site administrator `by`, unless one runs or the backup does: the
   * two never run at once, since a backup taken halfway through a restore is of neither. With no
   * `source.dir`, the newest verified backup of `source.host` (its index.json, one R2 read).
   */
  async start(
    source: { host: string; dir?: string | undefined },
    by: { id: number; login: string },
  ): Promise<RestoreStarted> {
    if (this.going() !== null || this.starting)
      return { started: false, why: "a restore is running" };
    const backup =
      await this.env.BackupDomain.getByName(BACKUP_OBJECT).instance();
    if (backup.running) return { started: false, why: "a backup is running" };
    let dir = source.dir;
    const container = this.ctx.container;
    if (container === undefined) {
      // No Container here: the process that runs the restore reads the bucket its own egress gives it,
      // not this binding, so the folder is taken as named.
      if (dir === undefined)
        return {
          started: false,
          why: "no Container runs here: name the backup's dir, and run scripts/restore-run.ts itself",
        };
    } else if (dir === undefined) {
      const index = await this.env.backups.get(`${source.host}/index.json`);
      const listed: unknown =
        index === null ? null : await index.json<unknown>();
      const backups: unknown = Reflect.get(Object(listed), "backups");
      const newest: unknown = Array.isArray(backups)
        ? backups.find(
            (e: unknown) => Reflect.get(Object(e), "verified") === true,
          )
        : undefined;
      const found: unknown = Reflect.get(Object(newest), "dir");
      if (typeof found !== "string")
        return {
          started: false,
          why: `${source.host} has no verified backup in this instance's bucket`,
        };
      dir = found;
    } else if (
      (await this.env.backups.head(`${source.host}/${dir}/files.json`)) === null
    )
      return {
        started: false,
        why: `${source.host}/${dir} isn't a backup in this instance's bucket`,
      };
    const run: RestoreRun = {
      id: crypto.randomUUID(),
      by,
      source: { host: source.host, dir } satisfies RestoreSource,
      startedAt: Date.now(),
      step: "accounts",
      counts: NO_COUNTS,
      starts: 0,
    };
    const { kv } = this.ctx.storage;
    if (this.going() !== null)
      return { started: false, why: "a restore is running" };
    for (const [key] of kv.list({ prefix: REPO })) kv.delete(key);
    for (const key of [MADE, LATER, FAILED, WAS_PUBLIC]) kv.delete(key);
    kv.put(RUN, run);
    await this.ctx.storage.setAlarm(run.startedAt + RUN_LIMIT_MS);
    if (container === undefined) {
      console.log(
        "restore: no Container runs here: run scripts/restore-run.ts itself",
      );
      return { started: true, id: run.id };
    }
    const why = await this.launch(container, run);
    if (why !== null) {
      this.end(false, `not started: ${why}`);
      return { started: false, why };
    }
    return { started: true, id: run.id };
  }

  /** Start the Container for `run`; null once it's up, else why not. */
  private async launch(
    container: Container,
    run: RestoreRun,
  ): Promise<string | null> {
    const start = restoreStart(
      this.env,
      container.images["backup"],
      run.source,
    );
    if ("why" in start) return start.why;
    this.starting = true;
    this.held = false;
    try {
      const up = await startWatched(container, this.plan(start.options), () => {
        this.ctx.storage.kv.put(RUN, {
          ...run,
          starts: run.starts + 1,
        } satisfies RestoreRun);
        return this.watch(container);
      });
      if (!up.up) return up.why;
      if (up.refused === undefined) this.held = true;
      console.log(`restore: Container started (${String(run.starts + 1)})`);
      return null;
    } finally {
      this.starting = false;
    }
  }

  /** At the limit, whatever still runs is stopped; a Container stopped without its end said is started again. */
  override async alarm(): Promise<void> {
    const run = this.going();
    if (run === null) return;
    const container = this.ctx.container;
    if (Date.now() >= run.startedAt + RUN_LIMIT_MS) {
      this.end(
        false,
        `still running after ${String(RUN_LIMIT_MS / 3_600_000)} h: stopped`,
      );
      if (container?.running === true)
        await container.destroy("the restore's time limit");
      return;
    }
    if (container === undefined || container.running) return;
    if (run.starts >= MAX_STARTS) {
      this.end(
        false,
        `its Container stopped ${String(run.starts)} times without finishing`,
      );
      return;
    }
    const why = await this.launch(container, run);
    if (why !== null) {
      console.error(`restore: not started again: ${why}`);
      await this.ctx.storage.setAlarm(Date.now() + RESTART_MS * 4);
    } else await this.ctx.storage.setAlarm(run.startedAt + RUN_LIMIT_MS);
  }

  /** When the Container exits: a run it didn't end is started again soon (the alarm), from where it was. */
  private watch(container: Container): Promise<string> {
    const exited = (why: string): string => {
      if (this.going() !== null) {
        console.error(
          `restore: its Container stopped (${why}) before the run ended: starting it again`,
        );
        void this.ctx.storage.setAlarm(Date.now() + RESTART_MS);
      }
      return why;
    };
    const ended = container.monitor().then(
      () => exited("exited 0"),
      (e: unknown) => {
        const code: unknown = Reflect.get(Object(e), "exitCode");
        return exited(
          typeof code === "number" ? `exited ${String(code)}` : messageOf(e),
        );
      },
    );
    this.ctx.waitUntil(ended);
    return ended;
  }

  private end(ok: boolean, why: string): void {
    const run = this.going();
    if (run === null) return;
    this.ctx.storage.kv.put(RUN, {
      ...run,
      ended: { at: Date.now(), ok, why },
    } satisfies RestoreRun);
    (ok ? console.log : console.error)(
      `restore: ${ok ? "done" : "failed"} (${why})`,
    );
  }

  /** On the internet, for nothing but its calls to githost.internal: RestoreEgress. Ready once started. */
  private plan(options: ContainerStartupOptions): StartPlan<Fetcher> {
    return {
      name: "RestoreDomain",
      out: {
        hosts: [BACKUP_EGRESS_HOST],
        egress: () => {
          const egress: unknown = Reflect.get(
            this.ctx.exports,
            "RestoreEgress",
          );
          const fetcher: unknown =
            typeof egress === "function"
              ? Reflect.apply(egress, undefined, [{ props: { restore: true } }])
              : egress;
          if (!isFetcher(fetcher))
            throw new Error("RestoreDomain: no RestoreEgress in ctx.exports");
          return fetcher;
        },
      },
      internet: false,
      options: () => Promise.resolve(options),
      idleMs: IDLE_MS,
      healthy: null,
      waitsMs: [],
    };
  }
}

meterRows(RestoreDomain, ["heard", "progress", "start", "running", "resume"]);

export { RESTORE_OBJECT };
