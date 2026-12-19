#!/usr/bin/env node
// The scheduled backup end to end on this machine (docs/selfhost/backup.md, "Scheduled backups"):
// scripts/backup-scheduled.ts run as the backup Container runs it, with no githost credential, its
// calls going through BackupEgress's own code with the engine's instance-export seal, and its copy
// going to the bucket through the same egress, as the engine's binding to it. Then the copy is read back
// and checked.
//
//   node tests/backup/scheduled.ts
//
// 1. This code is served with a fresh state, claimed, and seeded (seed.ts), as run.ts does.
// 2. A loopback proxy stands in for the Container's outbound intercept: each call is handed to
//    backupEgress (apps/engine/src/backup-egress.ts) with a seal signed by the engine's SERVICE_KEYS
//    from this instance's key set, as BackupEgress does in production.
// 3. backup-scheduled.ts runs against the proxy with no credential of any kind, uploading through it to
//    a bucket in memory locked as githost-backups is (apps/engine/test/backup-bucket.ts). It must exit 0.
// 4. The copy is downloaded (backup-upload.ts) and verified, and it must hold every repository and
//    account the administrator sees. A call the api refused as outside a backup's reads fails the run
//    and is named, since it means instance-export.ts's list lacks a route the backup needs.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { keysIn } from "../../config/keys.ts";
import {
  backupEgress,
  type BackupBucket,
} from "../../apps/engine/src/backup-egress.ts";
import { memoryBucket } from "../../apps/engine/test/backup-bucket.ts";
import type { BackupReportBody } from "../../packages/lib/src/backup-run.ts";
import { CLAIMS_MS } from "../../packages/lib/src/claims.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { bindingTarget, download } from "../../scripts/backup-upload.ts";
import { projectDir } from "../../scripts/backup-projects.ts";
import {
  client,
  fetchSaying,
  told,
  verifyExport,
} from "../../scripts/backup.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { makeProject } from "./project.ts";
import { PEOPLE, seed } from "./seed.ts";
import { unsettledCi } from "./settled.ts";
import { addStray, STRAY, STRAY_ROWS } from "./stray.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const work = mkdtempSync(join(tmpdir(), "githost-scheduled-"));
const TOKEN = randomBytes(16).toString("hex");
const ROOT = "root";
const HOST = "local.test";
const log = (s: string): void => {
  process.stderr.write(`[scheduled] ${s}\n`);
};
let serve: ChildProcess | undefined;

function stopServe(): void {
  if (serve?.pid === undefined) return;
  try {
    process.kill(-serve.pid, "SIGTERM");
  } catch {
    // gone already
  }
}

/** Serve this code on a fresh state and claim it, as run.ts does. */
async function served(
  state: string,
): Promise<{ base: string; admin: string; session: string }> {
  const port = await servePort();
  const base = `http://127.0.0.1:${String(port)}`;
  const code = randomBytes(32).toString("base64url");
  const idp = await claimIdp(base, [ROOT, ...PEOPLE]);
  const logPath = join(work, "serve.log");
  serve = spawn(process.execPath, [join(root, "scripts/serve-system.ts")], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_STATE_DIR: state,
      ADMIN_CLAIM: code,
      ...idp.env,
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const child = serve;
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(
      () => fail(new Error(`no "ready" in 15 min (${logPath})`)),
      15 * 60_000,
    );
    for (const s of [child.stdout!, child.stderr!])
      createInterface({ input: s }).on("line", (l) => {
        appendFileSync(logPath, l + "\n");
        if (s === child.stdout && l.includes("ready")) {
          clearTimeout(timer);
          ok();
        }
      });
    child.on("exit", (c, sig) => {
      clearTimeout(timer);
      fail(
        new Error(
          `serve exited (${String(sig ?? c)}) before ready; ${logPath}`,
        ),
      );
    });
  });
  const { token, session } = await claimFirstAdminSession(base, code, ROOT);
  return { base, admin: token, session };
}

/**
 * The Container's way out: each call becomes a Request to githost.internal, handed to backupEgress
 * with the engine's instance-export seal (as apps/engine/src/index.ts's instanceExportSeal makes it).
 * Refusals by api as outside a backup's reads are collected.
 */
async function egress(
  gateway: string,
  serviceKeys: string,
  refused: string[],
  bucket: BackupBucket,
  reports: BackupReportBody[],
): Promise<{ url: string; calls: () => number; close: () => Promise<void> }> {
  let calls = 0;
  const mint = async (): Promise<string> => {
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
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      calls++;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const answer = await backupEgress(
        new Request(`http://githost.internal${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(hasBody
            ? {
                body: Readable.toWeb(req),
                duplex: "half",
              }
            : {}),
        }),
        {
          run: true,
          // The test's api answers on its own origin: a plain fetch stands in for the engine's binding.
          api: {
            ApiService: { fetch: (r) => fetch(r) },
            origin: gateway,
            seal: mint,
          },
          host: HOST,
          bucket,
          heard: async () => {},
          report: (body) => {
            reports.push(body);
            return Promise.resolve();
          },
        },
      );
      if (answer.status === 403) {
        const text = await answer.clone().text();
        if (/outside a scheduled backup's reads|backup-egress/.test(text))
          refused.push(
            `${req.method ?? ""} ${req.url ?? ""}: ${text.slice(0, 200)}`,
          );
      }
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
    calls: () => calls,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

async function main(): Promise<string[]> {
  const failures: string[] = [];
  const state = join(work, "state");
  mkdirSync(state, { recursive: true });
  const t0 = Date.now();
  const host = await served(state);
  log(
    `serving ${host.base} after ${String(Math.round((Date.now() - t0) / 1000))} s`,
  );
  const manifest = await seed({
    base: host.base,
    admin: host.admin,
    adminSession: host.session,
    acceptance: TOKEN,
    work: join(work, "git"),
  });
  for (
    let t = Date.now();
    unsettledCi(state).length > 0 && Date.now() - t < 600_000;
  )
    await new Promise((r) => setTimeout(r, 1000));
  log(`seeded: ${Object.keys(manifest.repos).join(", ")}`);
  const hal = manifest.principals.hal;
  const port = manifest.issues?.svc?.port;
  if (hal === undefined || port === undefined)
    throw new Error("the seed lacks hal or uporg/svc's issue");
  const project = await makeProject(client(host.base, hal.token), [
    { owner: "uporg", repo: "svc", number: port },
  ]);
  const strays = addStray(state);

  const engineKeys = keysIn(join(state, "keys.json")).service.engine;
  if (engineKeys === undefined)
    throw new Error("this instance's key set has no engine ring");
  const refused: string[] = [];
  const reports: BackupReportBody[] = [];
  const way = await egress(
    host.base,
    engineKeys,
    refused,
    memoryBucket(),
    reports,
  );
  try {
    const run = spawn(
      process.execPath,
      [join(root, "scripts/backup-scheduled.ts")],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          GITHOST_URL: way.url,
          BACKUP_HOST: HOST,
          BACKUP_SHA: "0123456789ab",
          BACKUP_DIR: join(work, "scratch"),
          BACKUP_BUCKET_URL: `${way.url}/bucket`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    // Its output is what Cloudflare's logs would publish: kept here, passed on, and checked below.
    const lines: string[] = [];
    for (const s of [run.stdout, run.stderr])
      createInterface({ input: s }).on("line", (l) => {
        lines.push(l);
        process.stderr.write(`${l}\n`);
      });
    const code = await new Promise<number | null>((r) =>
      run.on("exit", (c) => r(c)),
    );
    log(
      `the run exited ${String(code)} after ${String(way.calls())} calls through the egress`,
    );
    if (code !== 0) failures.push(`backup-scheduled.ts exited ${String(code)}`);
    for (const r of refused)
      failures.push(`refused as outside a backup's reads: ${r}`);
    // It says what it did, once, at the end: every repository by name, and where the copy went.
    const report = reports[0];
    if (reports.length !== 1 || report === undefined)
      failures.push(`${String(reports.length)} reports, not 1`);
    else if (
      report.failed.length > 0 ||
      report.storeDamaged.length > 0 ||
      report.uploaded === null ||
      report.sha !== "0123456789ab" ||
      report.readback === null ||
      report.readback.problems.length > 0 ||
      report.readback.verified !== report.done.length
    )
      failures.push(`the report: ${JSON.stringify(report).slice(0, 500)}`);

    const back = join(work, "back");
    const d = await download(
      HOST,
      back,
      bindingTarget(`${way.url}/bucket`),
      verifyExport,
    );
    log(
      `downloaded and verified ${String(d.repositories.length)} repositories`,
    );
    // A table githost doesn't know (stray.ts) is in each copy, and the run says so.
    const said = lines.filter((l) =>
      l.includes(`${STRAY} (${String(STRAY_ROWS)} rows)`),
    ).length;
    if (strays === 0 || said !== strays)
      failures.push(
        `${STRAY} is in ${String(strays)} repositories, and the run says it copied it from ${String(said)}`,
      );
    // Every repository the administrator sees is in the copy.
    const seen = (await (
      await fetchSaying(`${host.base}/api/admin/repos?limit=500`, {
        headers: { authorization: `Bearer ${host.admin}` },
      })
    ).json()) as { full_name: string }[];
    const missing = seen
      .map((r) => r.full_name)
      .filter((n) => !d.repositories.includes(n));
    if (missing.length > 0)
      failures.push(`not in the copy: ${missing.join(", ")}`);
    const unreported = seen
      .map((r) => r.full_name)
      .filter((n) => report?.done.includes(n) !== true);
    if (unreported.length > 0)
      failures.push(`not in the report: ${unreported.join(", ")}`);
    // And its Project, private, which the download verified against its own checksums.
    if (!existsSync(join(projectDir(back, project), "contents.json")))
      failures.push(`not in the copy: Project ${project}`);
    if (!lines.some((l) => l.includes(", 1 Projects and ")))
      failures.push("the run's output doesn't count its one Project");
    if (lines.some((l) => l.includes(project) || l.includes("Launch plan")))
      failures.push("the run's output names a Project");
    // And the accounts, agents included.
    const accounts =
      readFileSync(join(back, "accounts.jsonl"), "utf8").trim().split("\n")
        .length - 1;
    log(`the copy holds ${String(accounts)} accounts`);
    if (accounts < PEOPLE.length + 1)
      failures.push(`only ${String(accounts)} accounts in the copy`);

    // The run read its own copy back from the bucket, every repository verifying, and said so.
    const readLine = lines.find((l) => l.includes("read back "));
    if (readLine === undefined)
      failures.push("the run printed no read-back line");
    else if (
      !readLine.includes(
        `${String(d.repositories.length)} of ${String(d.repositories.length)} repositories verify`,
      )
    )
      failures.push(`read back short: ${readLine}`);
    const index = await bindingTarget(`${way.url}/bucket`).getJson<{
      backups: { dir: string }[];
    }>(`${HOST}/index.json`);
    const last = index?.backups.at(-1)?.dir;
    const readback =
      last === undefined
        ? null
        : await bindingTarget(`${way.url}/bucket`).getJson<{
            verified: number;
            problems: Record<string, string[]>;
          }>(`${HOST}/${last}/readback.json`);
    if (readback === null) failures.push("no readback.json beside the backup");
    else if (Object.keys(readback.problems).length > 0)
      failures.push(
        `readback.json names problems: ${JSON.stringify(readback.problems).slice(0, 300)}`,
      );

    // And its output names no repository: private repositories' names are their owners' business.
    for (const name of seen.map((r) => r.full_name))
      for (const form of [name, encodeURIComponent(name)]) {
        const at = lines.find((l) => l.includes(form));
        if (at !== undefined)
          failures.push(`the run's output names ${name}: ${at.slice(0, 200)}`);
      }
  } finally {
    await way.close();
  }
  return failures;
}

try {
  const failures = await main();
  stopServe();
  if (failures.length > 0) {
    log(`FAILED:\n  ${failures.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    log(
      "ok: a scheduled backup ran with no credential, and its copy reads back whole",
    );
    rmSync(work, { recursive: true, force: true });
  }
} catch (e) {
  stopServe();
  log(`FAILED: ${told(e)}\n${(e as Error).stack ?? ""} (work kept in ${work})`);
  process.exitCode = 1;
}
// Done either way: a handle the run's servers leave open would otherwise keep this waiting forever,
// and a gate waiting on it with it.
process.exit();
