// BackupEgress: the way to githost from the instance's backup Container (backup-domain.ts; docs/selfhost/
// backup.md, "Scheduled backups"). Its script (scripts/backup-scheduled.ts) calls http://githost.internal,
// which BackupDomain intercepts for this, and holds no githost credential: each call is rebuilt here from
// its parts and goes on to the instance's public origin with a seal made here for that one call, good
// for a minute, which api takes only on the routes a backup reads (apps/api/src/admin/instance-export.ts).
// Whatever the Container sent as its credential stays here. The bucket the backup goes to it reaches over
// the internet, with a token for that bucket alone.
//
// At most two subrequests a request: the call itself, both ways streamed (a redirect is handed back,
// never followed), and, when githost accepted it, telling BackupDomain, which keeps the Container from
// being stopped as idle while it works (backup-domain.ts IDLE_MS).
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** The host the backup script calls: its GITHOST_URL (backup-domain.ts). */
const BACKUP_EGRESS_HOST = "githost.internal";

/** The request headers passed on, all the backup's client sends but its credential. */
const HEADERS = [
  "accept",
  "content-length",
  "content-type",
  "user-agent",
] as const;

/** The methods a backup's calls have: reads, and an export's start and its deletion. */
const METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "DELETE"]);

async function refuse(req: Request, message: string): Promise<Response> {
  await req.body?.cancel();
  return toHttpErrorResponse(
    new HttpError({ status: 403, type: "backup-egress", message }),
  );
}

/** Tell the Container's object that it was heard. It never costs the backup its answer. */
async function said(heard: Promise<void>): Promise<void> {
  try {
    await heard;
  } catch (e) {
    console.error(
      `backup egress: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * A call out of the backup Container: to githost's API, under a seal `mint` makes for this call. `run`
 * is whether BackupDomain started the Container this comes from (its props); nothing else calls this.
 */
async function backupEgress(
  req: Request,
  to: {
    run: boolean;
    gateway: string;
    /** The instance-export seal, for a minute. */
    mint: () => Promise<string>;
    heard: () => Promise<void>;
    send: (req: Request) => Promise<Response>;
  },
): Promise<Response> {
  const url = new URL(req.url);
  if (!to.run || url.hostname !== BACKUP_EGRESS_HOST)
    return refuse(req, "githost.internal answers only the backup's Container");
  // Parsing has resolved any dots: what's matched is what the origin routes by.
  if (!url.pathname.startsWith("/api/") || !METHODS.has(req.method))
    return refuse(req, "githost.internal takes only a backup's calls to /api/");
  const headers = new Headers();
  for (const name of HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("authorization", "Bearer " + (await to.mint()));
  // Unencoded, every hop: githost.ai's edge would brotli an answer, this Worker's fetch decode it, and
  // the runtime encode it again for the Container, and no step of that can be checked from either end.
  // As it is, the answer keeps the length the origin gave it, which the Container's client holds the
  // body to. The 03:17 run's export start reached the Container without its first ~20 KB (program
  // notebook port-backup-auth.md, "The lost start"); whatever lost it, a short body now fails as one.
  headers.set("accept-encoding", "identity");
  const answer = await to.send(
    new Request(new URL(url.pathname + url.search, to.gateway), {
      method: req.method,
      headers,
      body: req.body,
      // Streamed both ways (Node, which tests run in, needs it said).
      ...(req.body !== null ? { duplex: "half" } : {}),
      redirect: "manual",
    }),
  );
  if (answer.ok) await said(to.heard());
  return answer;
}

export { BACKUP_EGRESS_HOST, backupEgress };
