// The engine Worker (config/workers.ts; program design/repo-packs.md): EngineDomain, which fronts
// each repository's Container; JobDomain, each CI job's Container; ContainerDomain, each agent's;
// EngineEgress, JobEgress, ContainerEgress and KeyDoor, what those Containers' calls out reach; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import {
  BACKUP_PURPOSE,
  parseDeploy,
  type InstanceStatus,
} from "@githost/lib/backup-run";
import { codeVersionOf } from "@githost/lib/code-version";
import {
  INSTANCE_RESTORE,
  RESTORE_PURPOSE,
  parseStart,
} from "@githost/lib/restore-run";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { agentEgress } from "./agent-egress.ts";
import * as AgentKeys from "./agent-keys.ts";
import type * as AgentGithost from "./agent-githost.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { BACKUP_OBJECT } from "./backup-domain.ts";
import { backupEgress } from "./backup-egress.ts";
import { backupBucket } from "./backup-r2.ts";
import { RESTORE_OBJECT } from "./restore-domain.ts";
import { restoreEgress } from "./restore-egress.ts";
import { githostOf } from "./container-domain.ts";
import { egress, type EgressProps } from "./egress.ts";
import { engineSecrets } from "./engine-domain.ts";
import {
  logDeleteRoute,
  logGetRoute,
  logPartsRoute,
  logRangeRoute,
} from "./logs.ts";
import { planRoute } from "./plan-route.ts";
import { mintReportClaims } from "./report-claims.ts";
import { type EgressJob, jobEgress } from "./runner-egress.ts";
import { egressSend, keyEgress } from "./key-egress.ts";
import {
  concatTailRoute,
  logPutRoute,
  packsRoute,
  putRoute,
} from "./service.ts";
import workflowWasm from "../build/workflow.wasm";

export { EngineDomain } from "./engine-domain.ts";
export { EngineReader } from "./engine-reader.ts";
export { ContainerDomain } from "./container-domain.ts";
export { JobDomain } from "./job-domain.ts";
export { BackupDomain } from "./backup-domain.ts";
export { RestoreDomain } from "./restore-domain.ts";
// Retired, exported for one more release (runner-domain.ts).
export { RunnerDomain } from "./runner-domain.ts";

/** The Container's egress (egress.ts): one R2 call per request, under the call's egress token. */
export class EngineEgress extends WorkerEntrypoint<EngineEnv, EgressProps> {
  override fetch(req: Request): Promise<Response> {
    return egress(req, {
      packs: this.env.packs,
      secrets: engineSecrets(this.env.SERVICE_KEYS),
      repo: this.ctx.props.repo,
      readOnly: this.ctx.props.reader === true,
      uploads: {
        own: (repo, key, uploadId, until) =>
          this.env.EngineDomain.getByName(repo).ownUpload(key, uploadId, until),
        ended: (repo, uploadId) =>
          this.env.EngineDomain.getByName(repo).uploadEnded(uploadId),
      },
      now: Date.now(),
    });
  }
}

/** What a job's object gives its Container's start: the job it has to itself. */
interface JobEgressProps {
  readonly job?: EgressJob | undefined;
}

/** A job's Container's egress (runner-egress.ts): per request, one call to the public origin, and one to say it was accepted. */
export class JobEgress extends WorkerEntrypoint<EngineEnv, JobEgressProps> {
  override fetch(req: Request): Promise<Response> {
    return jobEgress(req, {
      job: this.ctx.props.job,
      gateway: this.env.RUNNER_GATEWAY,
      mint: (job) => mintReportClaims(this.env.SERVICE_KEYS, job),
      heard: async (job) => {
        await this.env.JobDomain.getByName(
          String(job.repoId) + "-" + String(job.jobId),
        ).heard();
      },
      send: (r) => fetch(r),
    });
  }
}

/** What ContainerDomain gives each Container start: whose it is. */
interface ContainerEgressProps {
  readonly of?: AgentGithost.Of | undefined;
  /** This start of the container (ContainerDomain's), which the sign-in is given to once (agent-login.ts). */
  readonly boot?: string | undefined;
}

/** An agent's Container's calls to gateway.internal (agent-egress.ts). */
export class ContainerEgress extends WorkerEntrypoint<
  EngineEnv,
  ContainerEgressProps
> {
  override async fetch(req: Request): Promise<Response> {
    try {
      // Whose container this is, as its start said. A container's intercept outlives a deploy with the
      // props it was given, so a field added here is absent for every container started before it
      // (07:30Z 17 Dec: `boot` refused every running agent's calls until each was ended as silent):
      // only `of` is required, and each use of a later field says what its absence means.
      const { of, boot } = this.ctx.props;
      if (of === undefined)
        throw new HttpError({
          status: 403,
          message: "No container calls this",
        });
      return await agentEgress(req, {
        of,
        boot,
        githost: githostOf(this.env),
        folders: this.env.folders,
        afterwards: (work) => {
          this.ctx.waitUntil(work);
        },
      });
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }
}

/** What BackupDomain gives its Container's start: that it's the backup's. */
interface BackupEgressProps {
  readonly run?: true | undefined;
}

/**
 * The instance-export seal on one of the backup's calls (backup-egress.ts): the engine's, for api,
 * anonymous, good for a minute. api acts on it as the instance's first site administrator, on the
 * routes a backup reads and no others (apps/api/src/admin/instance-export.ts).
 */
async function instanceExportSeal(serviceKeys: string): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "engine",
    ring: "service",
  });
  const now = Date.now();
  return await signClaims(
    key,
    {
      sub: { kind: "service", purpose: "instance-export", anonymous: true },
      aud: ["api"],
      exp: now + CLAIMS_MS,
      rid: crypto.randomUUID(),
    },
    now,
  );
}

/** The backup Container's calls to githost.internal (backup-egress.ts): per request, the call or the bucket's, and telling BackupDomain. */
export class BackupEgress extends WorkerEntrypoint<
  EngineEnv,
  BackupEgressProps
> {
  override fetch(req: Request): Promise<Response> {
    return backupEgress(req, {
      run: this.ctx.props.run === true,
      api: {
        ApiService: this.env.ApiService,
        origin: this.env.RUNNER_GATEWAY,
        seal: () => instanceExportSeal(this.env.SERVICE_KEYS),
      },
      // As backupStart names the instance to the Container (BACKUP_HOST).
      host: new URL(this.env.RUNNER_GATEWAY).host,
      bucket: backupBucket(this.env.backups),
      heard: () => this.env.BackupDomain.getByName(BACKUP_OBJECT).heard(),
      report: (body) =>
        this.env.BackupDomain.getByName(BACKUP_OBJECT).report(body),
    });
  }
}

/** What RestoreDomain gives its Container's start: that it's the restore's. */
interface RestoreEgressProps {
  readonly restore?: true | undefined;
}

/**
 * The instance-restore claim on one of the restore's calls (restore-egress.ts): the engine's, for api,
 * acting for the administrator who started run `id`, which its purpose names
 * (`instance-restore/<id>`), good for a minute. api takes it only on the restore's own requests, only
 * while that run is going and was theirs (apps/api/src/admin/instance-restore.ts).
 */
async function instanceRestoreSeal(
  serviceKeys: string,
  id: string,
  by: number,
): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "engine",
    ring: "service",
  });
  const now = Date.now();
  return await signClaims(
    key,
    {
      sub: { kind: "service", purpose: `${INSTANCE_RESTORE}/${id}`, for: by },
      aud: ["api"],
      exp: now + CLAIMS_MS,
      rid: crypto.randomUUID(),
    },
    now,
  );
}

/** The restore Container's calls to githost.internal (restore-egress.ts). */
export class RestoreEgress extends WorkerEntrypoint<
  EngineEnv,
  RestoreEgressProps
> {
  override fetch(req: Request): Promise<Response> {
    const domain = this.env.RestoreDomain.getByName(RESTORE_OBJECT);
    return restoreEgress(req, {
      restore: this.ctx.props.restore === true,
      api: {
        ApiService: this.env.ApiService,
        origin: this.env.RUNNER_GATEWAY,
      },
      seal: (id, by) => instanceRestoreSeal(this.env.SERVICE_KEYS, id, by),
      bucket: backupBucket(this.env.backups),
      domain: {
        sealFor: () => domain.sealFor(),
        resume: () => domain.resume(),
        progress: (body) => domain.progress(body),
        heard: () => domain.heard(),
      },
    });
  }
}

/** api's claim for a site administrator's restore calls: api asked auth first. */
const RESTORE_ADMIN = { iss: ["api"], purpose: RESTORE_PURPOSE } as const;
/** The most an administrator's start may be. */
const START_MAX_BYTES = 1024;

/** repo's seal on a planning call (routes.ts). */
const PLAN = { iss: ["repo"], purpose: "ci.plan" } as const;
/** api's claim for a site administrator's backup calls (lib's backup-run.ts): api asked auth first. */
const BACKUP_ADMIN = { iss: ["api"], purpose: BACKUP_PURPOSE } as const;
/** The most a deploy's record may be: a version and a sentence. */
const DEPLOY_MAX_BYTES = 4096;

/**
 * An agent's or a CI job's Container's HTTPS calls to one host its saved keys go to (key-egress.ts): a
 * stand-in becomes the key if githost says so now, and the key is starred out of the answer. Registered by
 * ContainerDomain or JobDomain for each such host as the Container starts; the props are theirs, never
 * anything the Container says.
 */
/** `req` to `url` made HTTPS, on the default port. */
function https(url: URL, req: Request): Request {
  const to = new URL(url);
  to.protocol = "https:";
  to.port = "";
  return new Request(to, req);
}

export class KeyDoor extends WorkerEntrypoint<
  EngineEnv,
  Partial<AgentKeys.KeyDoorProps>
> {
  override async fetch(req: Request): Promise<Response> {
    // As the start that registered this intercept said. An intercept outlives a deploy with the props it
    // was given (githost#87), so a field added here is absent for
    // every container, CI job or mirror push already running: only the three fields every door has had are
    // required, and each later one says what its absence means (`upgrade`: not upgraded).
    const { caller, host, standIns, upgrade } = this.ctx.props;
    const opens = this.env.KEYS_PRIVATE_KEYS;
    if (
      caller === undefined ||
      host === undefined ||
      standIns === undefined ||
      opens === undefined
    ) {
      await req.body?.cancel();
      return new Response("githost: no container calls this", { status: 403 });
    }
    // A door closed (a mirror's, after its push): the host is refused, since an intercept can't be removed.
    if (standIns.length === 0) {
      await req.body?.cancel();
      return new Response(
        `githost: this container's calls to ${host} are closed`,
        { status: 403 },
      );
    }
    const githost = githostOf(this.env);
    // The mirror's plain HTTP, on the same machine, goes on as HTTPS; nothing else is upgraded.
    const url = new URL(req.url);
    const sent =
      upgrade === true && url.protocol === "http:" ? https(url, req) : req;
    return await keyEgress(sent, {
      who: AgentKeys.whoOf(caller),
      host,
      standIns,
      opens,
      ask: (question) => AgentKeys.askUse(githost, caller, question),
      send: egressSend,
      sized: (bytes) => new FixedLengthStream(bytes),
    });
  }
}

/** EngineService: planning for repo (plan-route.ts), and streams and storage (service.ts: concat, tmp, delete, list, put; logs.ts: a CI log's put, range and get, and expired logs' delete. Imports' uploads are repo's, read back through EngineEgress). */
export default class EngineService extends WorkerEntrypoint<EngineEnv> {
  /** The backup (resources.ts crons): hourly, one call, to BackupDomain, which starts one when it's due. */
  override async scheduled(): Promise<void> {
    const r = await this.env.BackupDomain.getByName(BACKUP_OBJECT).run();
    if (!r.started) console.log(`backup: not started: ${r.why}`);
  }

  override async fetch(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      const [, first, route] = url.pathname.split("/");
      if (first === "backup") return await this.backup(req, url, route);
      if (first === "instance") return await this.instance(req, route);
      if (first === "restore") return await this.restore(req, route);
      if (
        (first !== "packs" && first !== "logs" && first !== "plan") ||
        route === undefined
      )
        throw new HttpError({ status: 404, message: "Not found" });
      if (req.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      const keys = await importIssuerKeys(
        this.env.PRINCIPAL_PUBLIC_KEYS,
        this.env.SERVICE_PUBLIC_KEYS,
      );
      if (first === "plan") {
        requireService(
          await getAuthClaims(req, { keys, self: "engine" }),
          PLAN,
        );
        return await planRoute(route, req, workflowWasm);
      }
      if (first === "logs") {
        if (route === "put") {
          if (req.body === null)
            throw new HttpError({ status: 400, message: "No log" });
          return await logPutRoute(req.body, { packs: this.env.packs, keys });
        }
        if (route === "get")
          return await logGetRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "range")
          return await logRangeRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "parts")
          return await logPartsRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "delete")
          return await logDeleteRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        throw new HttpError({ status: 404, message: "Not found" });
      }
      if (route === "put") {
        if (req.body === null)
          throw new HttpError({ status: 400, message: "No pack" });
        return await putRoute(req.body, { packs: this.env.packs, keys });
      }
      // A concat with a tail is framed: the request, then the tail's bytes.
      if (
        route === "concat" &&
        req.headers.get("content-type") === "application/octet-stream"
      ) {
        if (req.body === null)
          throw new HttpError({ status: 400, message: "No tail" });
        return await concatTailRoute(req.body, {
          packs: this.env.packs,
          keys,
        });
      }
      return await packsRoute(route, await req.json(), {
        packs: this.env.packs,
        keys,
      });
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }

  /**
   * A site administrator's backup calls, on api's S(api, backup): `GET /backup`, the latest run and its
   * report (BackupDomain.status); `POST /backup/run`, start one (`?force=1` passes over the schedule,
   * never over a run that's going). One call to BackupDomain.
   */
  private async backup(
    req: Request,
    url: URL,
    route: string | undefined,
  ): Promise<Response> {
    const get = route === undefined && req.method === "GET";
    const run = route === "run" && req.method === "POST";
    if (!get && !run) {
      await req.body?.cancel();
      throw new HttpError({ status: 404, message: "Not found" });
    }
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    requireService(
      await getAuthClaims(req, { keys, self: "engine" }),
      BACKUP_ADMIN,
    );
    const domain = this.env.BackupDomain.getByName(BACKUP_OBJECT);
    const answer = get
      ? await domain.status()
      : await domain.run(url.searchParams.get("force") === "1");
    return Response.json(answer);
  }

  /**
   * A site administrator's restore, on api's S(api, restore) acting for them: `GET /restore`, the latest
   * run (RestoreDomain.status); `POST /restore/start?login=<their login>` with {host?, dir?}, start one
   * from a backup in the bucket (this instance's own host and its newest verified backup by default).
   * `GET /restore/running?id=&by=`: whether that run is going and theirs, which api asks before it acts
   * on the restore's claim (on S(api, instance-restore)). One call to RestoreDomain.
   */
  private async restore(
    req: Request,
    route: string | undefined,
  ): Promise<Response> {
    const url = new URL(req.url);
    const get = route === undefined && req.method === "GET";
    const start = route === "start" && req.method === "POST";
    const running = route === "running" && req.method === "GET";
    if (!get && !start && !running) {
      await req.body?.cancel();
      throw new HttpError({ status: 404, message: "Not found" });
    }
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const claims = requireService(
      await getAuthClaims(req, { keys, self: "engine" }),
      running ? { iss: ["api"], purpose: INSTANCE_RESTORE } : RESTORE_ADMIN,
    );
    const domain = this.env.RestoreDomain.getByName(RESTORE_OBJECT);
    if (running) {
      const id = url.searchParams.get("id") ?? "";
      const by = Number(url.searchParams.get("by"));
      return Response.json({ running: await domain.running(id, by) });
    }
    if (get) return Response.json(await domain.status());
    if (claims.acting.kind !== "for")
      throw new HttpError({
        status: 403,
        message: "A restore is started for a site administrator",
      });
    const login = url.searchParams.get("login") ?? "";
    const text = await req.text();
    if (text.length > START_MAX_BYTES)
      throw new HttpError({
        status: 413,
        type: "contract",
        message: `a restore's start is at most ${String(START_MAX_BYTES)} bytes`,
      });
    let parsed: unknown;
    try {
      parsed = text === "" ? {} : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const body = parseStart(parsed);
    if (body === undefined || login === "")
      throw new HttpError({
        status: 400,
        type: "contract",
        message:
          "a restore's start is {host?, dir?}: a host's name, and its backup's folder (backups/<stamp>-<sha12>)",
      });
    const host = body.host ?? new URL(this.env.RUNNER_GATEWAY).host;
    return Response.json(
      await domain.start(
        { host, dir: body.dir },
        { id: claims.acting.id, login },
      ),
    );
  }

  /**
   * The instance's line for a site administrator, on api's S(api, backup) (program#393): `GET /instance`,
   * this engine's version beside BackupDomain's newest verified run, whether one runs, and the last
   * deploy; `POST /instance/deploy`, the deploying tool's record of a deploy. One call to BackupDomain.
   */
  private async instance(
    req: Request,
    route: string | undefined,
  ): Promise<Response> {
    const get = route === undefined && req.method === "GET";
    const deploy = route === "deploy" && req.method === "POST";
    if (!get && !deploy) {
      await req.body?.cancel();
      throw new HttpError({ status: 404, message: "Not found" });
    }
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    requireService(
      await getAuthClaims(req, { keys, self: "engine" }),
      BACKUP_ADMIN,
    );
    const domain = this.env.BackupDomain.getByName(BACKUP_OBJECT);
    if (deploy) {
      const text = await req.text();
      if (text.length > DEPLOY_MAX_BYTES)
        throw new HttpError({
          status: 413,
          type: "contract",
          message: `a deploy's record is at most ${String(DEPLOY_MAX_BYTES)} bytes`,
        });
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const body = parseDeploy(parsed);
      if (body === undefined)
        throw new HttpError({
          status: 400,
          type: "contract",
          message:
            'a deploy is {version, outcome: "held" | "rolled_back", why}: why null when it held, a sentence when it rolled back',
        });
      return Response.json(await domain.deployed(body), { status: 201 });
    }
    const held = await domain.instance();
    const version = this.env.VERSION;
    const uploaded =
      version === undefined ? Number.NaN : Date.parse(version.timestamp);
    return Response.json({
      version: codeVersionOf(version, this.env.GITHOST_COMMIT).tag,
      deployed_at: Number.isFinite(uploaded) ? uploaded : null,
      backup: held.backup,
      backup_running: held.running,
      deploy: held.deploy,
    } satisfies InstanceStatus);
  }
}
