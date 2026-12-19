// A restore as its Container runs it, on this machine (docs/selfhost/backup.md, "Restoring"): a backup
// folder uploaded to a bucket in memory, an administrator's POST /api/admin/restore on the instance,
// then scripts/restore-run.ts run as a process with no credential, its calls going through
// RestoreEgress's own code (apps/engine/src/restore-egress.ts) with the engine's instance-restore claim
// signed from the instance's key set, as RestoreEgress does in production.
//
// What stands in: the Container's outbound intercept (a loopback server), the bucket (memoryBucket,
// locked as githost-backups is), and RestoreDomain's keeping of the run's progress, which this keeps in
// memory. The instance's own RestoreDomain holds the run itself, started by the administrator's POST,
// and api asks it on every call whether that run is going and theirs, as it does in production.
import { spawn } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { bucketCall } from "../../apps/engine/src/backup-egress.ts";
import { restoreEgress } from "../../apps/engine/src/restore-egress.ts";
import { memoryBucket } from "../../apps/engine/test/backup-bucket.ts";
import { CLAIMS_MS } from "../../packages/lib/src/claims.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import {
  INSTANCE_RESTORE,
  NO_COUNTS,
  type RestoreFailure,
  type RestoreLater,
  type RestoreProgressBody,
  type RestoreRepoState,
  type RestoreRun,
} from "../../packages/lib/src/restore-run.ts";
import { bindingTarget, upload } from "../../scripts/backup-upload.ts";
import { client, verifyExport, type Client } from "../../scripts/backup.ts";

/** The host the backup is kept under in the bucket. */
const HOST = "restore.test";

/** A loopback server handing each request to `handle` as a Request to githost.internal. */
async function loopback(
  handle: (r: Request) => Promise<Response>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const answer = await handle(
        new Request(`http://githost.internal${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {}),
        }),
      );
      const out: Record<string, string> = {};
      answer.headers.forEach((v, k) => {
        if (k !== "content-encoding" && k !== "transfer-encoding") out[k] = v;
      });
      res.writeHead(answer.status, out);
      if (answer.body === null) res.end();
      else Readable.fromWeb(answer.body).pipe(res);
    })().catch((e: unknown) => {
      res.writeHead(502).end(String(e));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** What the run came to, as RestoreDomain would hold it, with the process's exit and what api refused. */
export interface LocalRestore {
  readonly exit: number | null;
  readonly run: RestoreRun;
  readonly repos: Readonly<Record<string, RestoreRepoState>>;
  readonly failed: readonly RestoreFailure[];
  readonly wasPublic: readonly string[];
  /** Calls api refused as outside a restore's requests: RESTORE_CALLS lacks a route the restore makes. */
  readonly refused: readonly string[];
  /** The accounts left out: the acceptance interface's own. */
  readonly leftOut: readonly string[];
  /** Whether the process was stopped short and started again. */
  readonly stopped: boolean;
}

/**
 * Restore the backup in folder `dir` (backupAll's) onto the instance at `base`, as administrator
 * `admin` starts it there, the way its Container would. `engineKeys` is that instance's engine
 * SERVICE_KEYS. `stopAfter`: stop the process after that many repositories are back and start it
 * again, as a deploy would its Container, so the run goes on from there.
 */
/** A restore started on the instance, which the caller drives itself: its id, who started it, and a client as it. */
export interface RestoreSession {
  readonly id: string;
  readonly me: { readonly id: number; readonly login: string };
  /** A client whose every request carries a fresh claim of the engine's for this restore (each lives a minute). */
  readonly client: Client;
}

/** The engine's claim for restore `id`, acting for `by`, as RestoreEgress signs it. */
async function sealOf(
  engineKeys: string,
  id: string,
  by: number,
): Promise<string> {
  const key = await importSigningKey(engineKeys, {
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

/**
 * A restore started on the instance (no Container: the engine takes the backup as named), for a test
 * to restore single repositories into names of its own through the restore's own door, as the
 * Container does. restoreLocally goes on with the same one.
 */
export async function restoreSession({
  base,
  admin,
  engineKeys,
}: {
  base: string;
  admin: string;
  engineKeys: string;
}): Promise<RestoreSession> {
  const c = client(base, admin);
  const me = await c.json<{ id: number; login: string }>("GET", "/api/v3/user");
  const started = await c.json<{ started: boolean; id?: string; why?: string }>(
    "POST",
    "/api/admin/restore",
    { body: { host: HOST, dir: "backups/20260101T000000Z-000000000000" } },
  );
  if (!started.started || started.id === undefined)
    throw new Error(`the restore didn't start: ${String(started.why)}`);
  const id = started.id;
  return {
    id,
    me,
    client: {
      base,
      req: async (method, path, opts) =>
        await client(base, await sealOf(engineKeys, id, me.id)).req(
          method,
          path,
          opts,
        ),
      json: async <T>(
        method: string,
        path: string,
        opts?: Parameters<Client["json"]>[2],
      ) =>
        await client(base, await sealOf(engineKeys, id, me.id)).json<T>(
          method,
          path,
          opts,
        ),
    },
  };
}

export async function restoreLocally({
  base,
  admin,
  engineKeys,
  dir,
  scratch,
  stopAfter,
  session,
}: {
  base: string;
  admin: string;
  engineKeys: string;
  dir: string;
  scratch: string;
  stopAfter?: number;
  /** A restore already started (restoreSession): this goes on with it rather than starting one. */
  session?: RestoreSession;
}): Promise<LocalRestore> {
  const bucket = memoryBucket();
  // The backup into the bucket, as the scheduled backup puts it there.
  const writer = await loopback((r) =>
    bucketCall(r, new URL(r.url), bucket, HOST, true),
  );
  let entryDir: string;
  try {
    const u = await upload(
      dir,
      HOST,
      // The commit the backup was taken on, as a deploy's tag names it; the local serve has none.
      "000000000000",
      bindingTarget(writer.url + "/bucket"),
      verifyExport,
    );
    entryDir = u.entry.dir;
  } finally {
    await writer.close();
  }
  const { id, me } =
    session ?? (await restoreSession({ base, admin, engineKeys }));
  // RestoreDomain's keeping, in memory: what the process says, and where it goes on from.
  let run: RestoreRun = {
    id,
    by: { id: me.id, login: me.login },
    source: { host: HOST, dir: entryDir },
    startedAt: Date.now(),
    step: "accounts",
    counts: NO_COUNTS,
    starts: 0,
  };
  const repos: Record<string, RestoreRepoState> = {};
  const made: string[] = [];
  let later: RestoreLater | null = null;
  const failed: RestoreFailure[] = [];
  let wasPublic: string[] = [];
  const refused: string[] = [];
  let doneSince = 0;
  let stopped = false;
  let stop: (() => void) | undefined;
  const progress = (b: RestoreProgressBody): boolean => {
    if (run.ended !== undefined) return false;
    for (const [n, st] of Object.entries(b.repos ?? {})) {
      repos[n] = st;
      if (st.state === "done") doneSince++;
    }
    made.push(...(b.made ?? []));
    if (b.later !== undefined) later = b.later;
    failed.push(...(b.failed ?? []));
    if (b.wasPublic !== undefined) wasPublic = [...b.wasPublic];
    run = {
      ...run,
      ...(b.step !== undefined ? { step: b.step } : {}),
      ...(b.counts !== undefined ? { counts: b.counts } : {}),
      ...(b.ended !== undefined
        ? { ended: { at: Date.now(), ...b.ended } }
        : {}),
    };
    if (stopAfter !== undefined && doneSince >= stopAfter && !stopped) {
      stopped = true;
      stop?.();
    }
    return true;
  };
  const egress = await loopback(async (r) => {
    const answer = await restoreEgress(r, {
      restore: true,
      api: { ApiService: { fetch: (x) => fetch(x) }, origin: base },
      seal: async (runId, by) => await sealOf(engineKeys, runId, by),
      bucket,
      domain: {
        sealFor: () =>
          Promise.resolve(
            run.ended === undefined ? { id, by: me.id, host: HOST } : null,
          ),
        resume: () =>
          Promise.resolve(
            run.ended === undefined
              ? { run, repos: { ...repos }, made: [...made], later }
              : null,
          ),
        progress: (b) => Promise.resolve(progress(b)),
        heard: () => Promise.resolve(),
      },
    });
    if (answer.status === 403) {
      const text = await answer.clone().text();
      if (/outside a restore's requests|restore-egress/.test(text))
        refused.push(
          `${r.method} ${new URL(r.url).pathname}: ${text.slice(0, 200)}`,
        );
    }
    return answer;
  });
  const once = (): Promise<number | null> =>
    new Promise((done, fail) => {
      run = { ...run, starts: run.starts + 1 };
      const child = spawn(
        process.execPath,
        [join(import.meta.dirname, "../../scripts/restore-run.ts")],
        {
          env: {
            ...process.env,
            GITHOST_URL: egress.url,
            BACKUP_BUCKET_URL: egress.url + "/bucket",
            RESTORE_HOST: HOST,
            RESTORE_DIR: entryDir,
            RESTORE_SCRATCH: scratch,
          },
          stdio: ["ignore", "inherit", "inherit"],
        },
      );
      stop = () => {
        stop = undefined;
        child.kill("SIGKILL");
      };
      child.on("exit", (code) => done(code));
      child.on("error", fail);
    });
  try {
    let exit = await once();
    // Stopped short, as a Container a deploy stops: started again, as RestoreDomain does.
    while (run.ended === undefined && run.starts < 5) exit = await once();
    // Set by progress, which TypeScript can't see from here.
    const left = later as RestoreLater | null;
    return {
      exit,
      run,
      repos,
      failed,
      wasPublic,
      refused,
      leftOut: left?.leftOut ?? [],
      stopped,
    };
  } finally {
    await egress.close();
  }
}
