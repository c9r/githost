// RestoreEgress: the way out of the instance's restore Container (restore-domain.ts; docs/selfhost/
// backup.md, "Restoring"). Its script (scripts/restore-run.ts) calls http://githost.internal, which
// RestoreDomain intercepts for this, and holds no credential of any kind:
//
// - /api/…: on to api through the engine's service binding (api-egress.ts), under the engine's claim
//   made here for that one call: `instance-restore/<run id>`, acting for the administrator who started
//   the run, good for a minute. api takes it only on the restore's own requests (apps/api/src/admin/
//   instance-restore.ts RESTORE_CALLS), only while that run is going and was started by them, and
//   serves each as that administrator, through a principal seal auth makes for it that names the run.
// - /bucket/<host>/…: the backup, read-only, through the engine's binding to the bucket
//   (backup-egress.ts bucketCall with `writes: false`), under the host the run reads alone.
// - GET /resume: where to go on from (RestoreDomain.resume); POST /progress: what it did
//   (RestoreDomain.progress), checked here first (lib's parseProgress).
//
// Nothing is answered once the run has ended: a Container that outlives its run can do nothing.
//
// Subrequests: RestoreDomain for the run (1), then the call (1, or up to 3 for a HEAD of an object in
// parts, as the backup's), then telling RestoreDomain it was heard (1).
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import {
  RESTORE_BODY_MAX_BYTES,
  parseProgress,
  type RestoreProgressBody,
  type RestoreResume,
} from "@githost/lib/restore-run";
import { apiEgress, type ApiAccess } from "./api-egress.ts";
import {
  BACKUP_EGRESS_HOST,
  BUCKET_PATH,
  bucketCall,
  type BackupBucket,
} from "./backup-egress.ts";

/** The methods a restore's calls to api have: it reads, makes, puts back and abandons. */
const RESTORE_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const RESUME_PATH = "/resume";
const PROGRESS_PATH = "/progress";

/** The going run, as the egress needs it: its id, who started it, and the host whose backup it reads. */
interface RestoreSeal {
  readonly id: string;
  readonly by: number;
  readonly host: string;
}

async function refuse(
  req: Request,
  message: string,
  status = 403,
): Promise<Response> {
  if (!req.bodyUsed) await req.body?.cancel();
  return toHttpErrorResponse(
    new HttpError({ status, type: "restore-egress", message }),
  );
}

async function said(heard: Promise<void>): Promise<void> {
  try {
    await heard;
  } catch (e) {
    console.error(
      `restore egress: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** POST /progress: checked, at most RESTORE_BODY_MAX_BYTES, and kept (one call to RestoreDomain). */
async function progressCall(
  req: Request,
  progress: (body: RestoreProgressBody) => Promise<boolean>,
): Promise<Response> {
  if (req.method !== "POST") return refuse(req, "progress is a POST", 405);
  const stated = Number(req.headers.get("content-length") ?? "");
  if (
    !Number.isSafeInteger(stated) ||
    stated < 0 ||
    stated > RESTORE_BODY_MAX_BYTES
  )
    return refuse(
      req,
      `progress states its content-length, at most ${String(RESTORE_BODY_MAX_BYTES)} bytes`,
      413,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(await req.text());
  } catch {
    parsed = undefined;
  }
  const body = parseProgress(parsed);
  if (body === undefined)
    return refuse(req, "progress is lib's RestoreProgressBody", 400);
  if (!(await progress(body)))
    return refuse(req, "the restore has ended", 409);
  return new Response(null, { status: 204 });
}

/**
 * A call out of the restore Container. `restore` is whether RestoreDomain started the Container this
 * comes from (its props); nothing else calls this.
 */
async function restoreEgress(
  req: Request,
  to: {
    restore: boolean;
    /** api through the engine's binding and the instance's origin; the seal is made here per call. */
    api: Omit<ApiAccess, "methods" | "seal">;
    /** The engine's instance-restore claim for run `id`, acting for account `by`. */
    seal: (id: string, by: number) => Promise<string>;
    bucket: BackupBucket;
    domain: {
      sealFor(): Promise<RestoreSeal | null>;
      resume(): Promise<RestoreResume | null>;
      progress(body: RestoreProgressBody): Promise<boolean>;
      heard(): Promise<void>;
    };
  },
): Promise<Response> {
  const url = new URL(req.url);
  if (!to.restore || url.hostname !== BACKUP_EGRESS_HOST)
    return refuse(req, "githost.internal answers only the restore's Container");
  if (url.pathname === PROGRESS_PATH)
    return await progressCall(req, (b) => to.domain.progress(b));
  if (url.pathname === RESUME_PATH) {
    if (req.method !== "GET") return refuse(req, "resume is a GET", 405);
    const resume = await to.domain.resume();
    return resume === null
      ? refuse(req, "no restore is going", 409)
      : Response.json(resume);
  }
  const run = await to.domain.sealFor();
  if (run === null) return refuse(req, "the restore has ended", 409);
  if (url.pathname.startsWith(BUCKET_PATH)) {
    const answer = await bucketCall(req, url, to.bucket, run.host, false);
    if (answer.ok && req.method !== "HEAD") await said(to.domain.heard());
    return answer;
  }
  const answer = await apiEgress(req, url, {
    ...to.api,
    seal: () => to.seal(run.id, run.by),
    methods: RESTORE_METHODS,
  });
  if (answer.ok) await said(to.domain.heard());
  return answer;
}

export type { RestoreSeal };
export { RESTORE_METHODS, restoreEgress };
