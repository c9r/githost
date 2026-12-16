// BackupDomain: the instance's scheduled backup, one Container at a time, named "instance" (docs/selfhost/
// backup.md, "Scheduled backups"). EngineService's cron asks it to `run` once a day. It starts the backup
// Container (scripts/backup.Dockerfile, scripts/backup-scheduled.ts), which exports the whole instance
// through BackupEgress and uploads it to the backup bucket, writing its index.json entry last. What it
// holds: the bucket's endpoint and a token for that bucket alone, and nothing of githost. Its calls to
// githost carry a seal BackupEgress makes for each, so no credential that reads the instance is ever in
// there (the selfhost rule: no site-admin token in a container, at any stage).
//
// What ends a run: the script's own exit. Failing that, its not being heard for IDLE_MS, since
// BackupEgress says so for each call githost accepts. Failing that, the alarm, at RUN_LIMIT_MS.
// What a run came to is in the bucket (index.json, written only for an upload that verified) and in
// the Worker's logs; `last` keeps the latest here too.
//
// Where no Container runs (local development, tests) there is nothing to start: the script runs as a
// process of its own there (docs/selfhost/backup.md), and `run` says so.
import type { Container, ContainerStartupOptions, Fetcher } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import { codeVersionOf } from "@githost/lib/code-version";
import { BACKUP_EGRESS_HOST } from "./backup-egress.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { resumeContainer, startContainer, type StartPlan } from "./container-start.ts";

/** The one object: an instance has one backup at a time. */
const BACKUP_OBJECT = "instance";
/** How long the Container may go unheard (no githost call accepted) before it's stopped: an upload to the bucket is the longest such stretch. */
const IDLE_MS = 60 * 60_000;
/** The longest a run may take, whatever it's doing. */
const RUN_LIMIT_MS = 6 * 60 * 60_000;
/** Disk for a whole copy of the instance, with room to grow: 16 GB (Cloudflare's instance types). */
const INSTANCE = "standard-3";
/** The bucket settings the script reads (scripts/backup-upload.ts targetFromEnv). */
const BUCKET_ENV = [
  "BACKUP_R2_ENDPOINT",
  "BACKUP_R2_BUCKET",
  "BACKUP_R2_ACCESS_KEY_ID",
  "BACKUP_R2_SECRET_ACCESS_KEY",
] as const;

/** The latest run, in the object's storage. */
const LAST = "last";
interface Run {
  readonly startedAt: number;
  readonly sha: string;
  /** Absent while it runs. */
  readonly ended?:
    | { readonly at: number; readonly ok: boolean; readonly why: string }
    | undefined;
}

/** `run`'s answer: whether a backup started, and if not, why. */
type Started =
  | { readonly started: true; readonly sha: string }
  | { readonly started: false; readonly why: string };

const isFetcher = (v: unknown): v is Fetcher =>
  (typeof v === "object" || typeof v === "function") &&
  v !== null &&
  typeof Reflect.get(v, "fetch") === "function";

const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * What a backup's Container is started with, or why it can't be: the commit deployed (the engine's
 * version tag, which a restore deploys first), the instance's name in the bucket (its public origin's
 * host), and the bucket's settings, all of them. Pure, so a test can say what a start would be.
 */
function backupStart(
  env: Pick<EngineEnv, "VERSION" | "RUNNER_GATEWAY"> &
    Partial<Record<(typeof BUCKET_ENV)[number], string | undefined>>,
  image: string | undefined,
): { options: ContainerStartupOptions; sha: string } | { why: string } {
  const sha = codeVersionOf(env.VERSION).tag;
  if (sha === null || !/^[0-9a-f]{12,40}$/.test(sha))
    return {
      why: "this upload of the engine has no commit as its version tag (a deploy sets it): a backup has to say which githost restores it",
    };
  let host: string;
  try {
    host = new URL(env.RUNNER_GATEWAY).host;
  } catch {
    return { why: `RUNNER_GATEWAY isn't an origin: ${env.RUNNER_GATEWAY}` };
  }
  const missing = BUCKET_ENV.filter((n) => (env[n] ?? "").trim() === "");
  if (missing.length > 0)
    return { why: `the backup bucket isn't configured: ${missing.join(", ")} not set` };
  const bucket = Object.fromEntries(BUCKET_ENV.map((n) => [n, env[n] ?? ""]));
  return {
    sha,
    options: {
      ...(image !== undefined ? { image } : {}),
      instance: INSTANCE,
      env: {
        GITHOST_URL: `http://${BACKUP_EGRESS_HOST}`,
        BACKUP_HOST: host,
        BACKUP_SHA: sha,
        BACKUP_DIR: "/backup",
        ...bucket,
      },
    },
  };
}

export class BackupDomain extends DurableObject<EngineEnv> {
  constructor(ctx: BackupDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await resumeContainer(ctx.container, IDLE_MS);
      if (ctx.container?.running === true) this.watch(ctx.container);
    });
  }

  /** githost accepted a call of the backup's, so it's working: this request is what keeps its Container. */
  heard(): void {}

  /** The latest run, for an operator's look (wrangler, a test). */
  last(): Run | null {
    return this.ctx.storage.kv.get<Run>(LAST) ?? null;
  }

  /** Start a backup unless one runs. */
  async run(): Promise<Started> {
    const { ctx } = this;
    const container = ctx.container;
    if (container === undefined)
      return { started: false, why: "no Container runs here: run scripts/backup-scheduled.ts itself" };
    if (container.running) return { started: false, why: "a backup is running" };
    const start = backupStart(this.env, container.images["backup"]);
    if ("why" in start) {
      console.error(`backup: not started: ${start.why}`);
      return { started: false, why: start.why };
    }
    try {
      await startContainer(container, this.plan(start.options));
    } catch (e) {
      console.error(`backup: not started: ${messageOf(e)}`);
      return { started: false, why: messageOf(e) };
    }
    ctx.storage.kv.put(LAST, { startedAt: Date.now(), sha: start.sha } satisfies Run);
    await ctx.storage.setAlarm(Date.now() + RUN_LIMIT_MS);
    this.watch(container);
    console.log(`backup: started on ${start.sha}`);
    return { started: true, sha: start.sha };
  }

  /** At the limit, whatever still runs is stopped. */
  override async alarm(): Promise<void> {
    const container = this.ctx.container;
    if (container?.running === true) {
      this.ended(false, `still running after ${String(RUN_LIMIT_MS / 3_600_000)} h: stopped`);
      await container.destroy("the backup's time limit");
    }
  }

  /** Record how the run ends, when this object is still here to see it. */
  private watch(container: Container): void {
    this.ctx.waitUntil(
      container.monitor().then(
        () => {
          this.ended(true, "exited 0");
        },
        (e: unknown) => {
          const code: unknown = Reflect.get(Object(e), "exitCode");
          this.ended(false, typeof code === "number" ? `exited ${String(code)}` : messageOf(e));
        },
      ),
    );
  }

  private ended(ok: boolean, why: string): void {
    const { kv } = this.ctx.storage;
    const run = kv.get<Run>(LAST);
    if (run === undefined || run.ended !== undefined) return;
    kv.put(LAST, { ...run, ended: { at: Date.now(), ok, why } } satisfies Run);
    (ok ? console.log : console.error)(`backup: ${ok ? "done" : "failed"} (${why})`);
  }

  /** On the internet, for the bucket; its calls to githost through BackupEgress. Ready once started: it listens on nothing. */
  private plan(options: ContainerStartupOptions): StartPlan<Fetcher> {
    return {
      name: "BackupDomain",
      out: {
        host: BACKUP_EGRESS_HOST,
        egress: () => {
          const egress: unknown = Reflect.get(this.ctx.exports, "BackupEgress");
          const fetcher: unknown =
            typeof egress === "function"
              ? Reflect.apply(egress, undefined, [{ props: { run: true } }])
              : egress;
          if (!isFetcher(fetcher)) throw new Error("BackupDomain: no BackupEgress in ctx.exports");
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
export { BACKUP_OBJECT, backupStart };
