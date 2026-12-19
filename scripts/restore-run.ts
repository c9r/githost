// A site administrator's restore of this instance from a backup in its bucket, as its restore Container
// runs it (docs/selfhost/backup.md, "Restoring"; githost#300; the engine's RestoreDomain starts it on
// POST /api/admin/restore): the backup read out of the bucket one repository at a time, each file
// checked against the sha256 the backup lists for it and each repository against its own export's
// checksums before anything of it is written, then restored with backup.ts's restoreAll, as the
// administrator who started it.
//
// It holds no credential. Configuration is its environment:
//   GITHOST_URL        `http://githost.internal`: its Durable Object's egress (the engine's RestoreEgress),
//                      which puts the engine's claim for this run on each call to /api/, where api serves it
//                      as the administrator who started the run, on the restore's own requests alone
//   BACKUP_BUCKET_URL  `http://githost.internal/bucket`: the same egress, which reads the bucket through
//                      the engine's binding and writes nothing (backup-upload.ts's bindingTarget)
//   RESTORE_HOST       the host whose backup it reads (this instance's own, unless the administrator said)
//   RESTORE_DIR        the backup's folder under it: `backups/<stamp>-<sha12>`
//   RESTORE_SCRATCH    where one repository at a time is brought out (default /backup/restore)
//
// It asks RestoreDomain where to go on from (GET /resume) and tells it as it goes (POST /progress), so
// a Container started again after a deploy or a lost machine passes over what's back and begins again
// the one it was in. When it ends it says so, and messages the administrator who started it.
//
// What it says: its log has counts and seconds, never a repository's name or an error carrying one,
// since a Container's output goes to Cloudflare's logs. The names go to RestoreDomain, which only a
// site administrator reads (GET /api/admin/restore).
//
// Where no Container runs (local development, tests), it runs as a process of its own with the same
// variables, against an egress that stands in (see tests/backup).
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  client,
  redact,
  restoreAll,
  verifyExport,
  type BackupReader,
} from "./backup.ts";
import { fetchListed, targetFromEnv, type FileList } from "./backup-upload.ts";
import { projectOfContents } from "./backup-projects.ts";
import { env } from "./env.ts";
import type {
  RestoreCounts,
  RestoreProgressBody,
  RestoreResume,
} from "../packages/lib/src/restore-run.ts";

const log = (s: string) => process.stderr.write(`[restore] ${s}\n`);

function need(name: string): string {
  const v = env(name);
  if (v === undefined || v === "") {
    log(`${name} is not set`);
    process.exit(2);
  }
  return v;
}

const url = need("GITHOST_URL").replace(/\/+$/, "");
const host = need("RESTORE_HOST");
const prefix = need("RESTORE_DIR");
const scratch = env("RESTORE_SCRATCH") ?? "/backup/restore";
const target = targetFromEnv(env);
if (Array.isArray(target)) {
  log(`${target.join(", ")} not set`);
  process.exit(2);
}

/** A call to RestoreDomain through the egress, tried again on a dropped connection or a 5xx. */
async function domain(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url + path, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status < 500 || attempt >= 5) return res;
      await res.arrayBuffer();
    } catch (e) {
      if (attempt >= 5) throw e;
    }
    await new Promise((r) => setTimeout(r, 2_000 * attempt));
  }
}

/** Tell RestoreDomain: a run that has ended (409) stops this Container at once. */
async function say(p: RestoreProgressBody): Promise<void> {
  const res = await domain("POST", "/progress", p);
  const text = await res.text();
  if (res.status === 409) {
    log(
      "the restore has ended (an administrator, or its time limit): stopping",
    );
    process.exit(1);
  }
  if (!res.ok)
    throw new Error(
      `progress wasn't kept: ${String(res.status)} ${redact(text)}`,
    );
}

const resumed = await domain("GET", "/resume");
if (!resumed.ok) {
  log(`no restore to go on with: ${String(resumed.status)}`);
  process.exit(resumed.status === 409 ? 0 : 1);
}
const from = (await resumed.json()) as RestoreResume;
const run = from.run;
if (run.source.host !== host || run.source.dir !== prefix) {
  log("this Container's backup isn't the run's: stopping");
  process.exit(2);
}
log(
  `${run.starts > 1 ? `going on (start ${String(run.starts)})` : "starting"} at ${run.step}: ${String(Object.keys(from.repos).length)} repositories begun before`,
);

const list = await target.getJson<FileList>(`${host}/${prefix}/files.json`);
if (list === null) {
  await say({
    ended: { ok: false, why: `${host}/${prefix} has no files.json` },
  });
  process.exit(1);
}
const byRepo = new Map<string, FileList["files"]>();
for (const f of list.files) {
  const m = /^([^/]+\/[^/]+)\/contents\.json$/.exec(f.path);
  if (m !== null) byRepo.set(m[1]!, []);
}
const own: FileList["files"] = [];
for (const f of list.files) {
  const repo = /^([^/]+\/[^/]+)\//.exec(f.path)?.[1];
  const held = repo === undefined ? undefined : byRepo.get(repo);
  if (held === undefined) own.push(f);
  else held.push(f);
}
const listed = new Map(list.files.map((f) => [f.path, f]));

let bytes = 0;
const root = join(scratch, "root");
const one = join(scratch, "repo");
const files = join(scratch, "file");
rmSync(scratch, { recursive: true, force: true });
// The backup's own files (accounts.jsonl, backup.json, its Projects under _projects/, …), each
// against its sha256.
for (const f of own)
  bytes += await fetchListed(target, f, join(root, ...f.path.split("/")));

const reader: BackupReader = {
  root,
  repositories: [...byRepo.keys()],
  projects: [
    ...new Set(
      list.files.flatMap((f) => {
        const p = projectOfContents(f.path);
        return p === undefined ? [] : [p];
      }),
    ),
  ],
  async file(repo, path) {
    const f = listed.get(`${repo}/${path}`);
    if (f === undefined) return null;
    const at = join(files, "one");
    rmSync(files, { recursive: true, force: true });
    bytes += await fetchListed(target, f, at);
    const text = readFileSync(at, "utf8");
    rmSync(files, { recursive: true, force: true });
    return text;
  },
  async repo(name) {
    rmSync(one, { recursive: true, force: true });
    for (const f of byRepo.get(name) ?? [])
      bytes += await fetchListed(target, f, join(one, ...f.path.split("/")));
    const dir = join(one, ...name.split("/"));
    const problems = await verifyExport(dir);
    if (problems.length > 0)
      throw new Error(`its export doesn't verify: ${problems.join("; ")}`);
    return dir;
  },
  bytes: () => bytes,
};

const t0 = Date.now();
let ended: { ok: boolean; why: string };
let counts: RestoreCounts = run.counts;
try {
  const out = await restoreAll(
    client(url, ""),
    reader,
    {
      counts: run.counts,
      repos: from.repos,
      made: new Set(from.made),
      later: from.later,
    },
    async (p) => {
      if (p.counts !== undefined) counts = p.counts;
      await say(p);
    },
  );
  counts = out.counts;
  const r = out.counts.repositories;
  ended = {
    ok: out.failed.length === 0,
    why: `${String(r.done)} of ${String(r.of)} repositories back${r.failed > 0 ? `, ${String(r.failed)} failed` : ""}; ${String(out.counts.accounts.made)} accounts made, ${String(out.counts.accounts.existing)} already here; ${String(out.failed.length)} failures in all; the acceptance interface's own left out (${String(out.counts.accounts.leftOut)} accounts, ${String(r.leftOut)} repositories)`,
  };
} catch (e) {
  ended = { ok: false, why: `stopped: ${(e as Error).message}` };
}
rmSync(scratch, { recursive: true, force: true });
const r = counts.repositories;
log(
  `${ended.ok ? "done" : "ended with failures"}: ${String(r.done)} of ${String(r.of)} repositories, ${String(r.failed)} failed, ${String(Math.round(bytes / 2 ** 20))} MiB read, ${String(Math.round((Date.now() - t0) / 1000))} s`,
);
// Told first: the message is the run's last write, and a run that has ended takes none.
try {
  await client(url, "").json(
    "POST",
    `/api/v3/users/${encodeURIComponent(run.by.login)}/messages`,
    {
      body: {
        text: `The restore you started from ${host}/${prefix} has ${ended.ok ? "finished" : "ended"}: ${ended.why}. What failed, by name, and the repositories the backup had public (private here until you publish each), are on the instance's administration page and at GET /api/admin/restore.`,
      },
    },
  );
} catch (e) {
  log(`the message wasn't sent: ${redact((e as Error).message)}`);
}
await say({ step: "done", counts, ended });
process.exit(ended.ok ? 0 : 1);
