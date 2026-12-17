#!/usr/bin/env node
// The scheduled backup end to end on this machine (docs/selfhost/backup.md, "Scheduled backups"):
// scripts/backup-scheduled.ts run as the backup Container runs it, with no githost credential, its
// calls going through BackupEgress's own code with the engine's instance-export seal, and its copy
// going to a bucket. Then the copy is read back and checked.
//
//   node tests/backup/scheduled.ts
//
// 1. This code is served with a fresh state, claimed, and seeded (seed.ts), as run.ts does.
// 2. A loopback proxy stands in for the Container's outbound intercept: each call is handed to
//    backupEgress (apps/engine/src/backup-egress.ts) with a seal signed by the engine's SERVICE_KEYS
//    from this instance's key set, as BackupEgress does in production.
// 3. backup-scheduled.ts runs against the proxy, uploading to an S3 bucket in memory locked as
//    githost-backups is. It must exit 0.
// 4. The copy is downloaded (backup-upload.ts) and verified, and it must hold every repository and
//    account the administrator sees. A call the api refused as outside a backup's reads fails the run
//    and is named, since it means instance-export.ts's list lacks a route the backup needs.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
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
import { backupEgress } from "../../apps/engine/src/backup-egress.ts";
import { CLAIMS_MS } from "../../packages/lib/src/claims.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { download, s3Target } from "../../scripts/backup-upload.ts";
import { verifyExport } from "../../scripts/backup.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { PEOPLE, seed } from "./seed.ts";
import { unsettledCi } from "./settled.ts";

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

/** An S3 bucket in memory, refusing overwrites under backups/ and packs/ as githost-backups' locks do. */
async function bucket(): Promise<{
  endpoint: string;
  close: () => Promise<void>;
}> {
  const objects = new Map<string, Buffer>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const key = decodeURIComponent(
        new URL(req.url ?? "", "http://x").pathname
          .split("/")
          .slice(2)
          .join("/"),
      );
      const held = objects.get(key);
      if (req.method === "PUT") {
        if (held !== undefined && /\/(backups|packs)\//.test(key))
          res.writeHead(409).end("<Code>ObjectLockedByBucketPolicy</Code>");
        else {
          objects.set(key, Buffer.concat(parts));
          res.writeHead(200).end();
        }
      } else if (held === undefined) res.writeHead(404).end();
      else if (req.method === "HEAD")
        res.writeHead(200, { "content-length": String(held.length) }).end();
      else res.writeHead(200).end(held);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    endpoint: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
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
          gateway,
          mint,
          heard: async () => {},
          send: (r) => fetch(r),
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

  const engineKeys = keysIn(join(state, "keys.json")).service.engine;
  if (engineKeys === undefined)
    throw new Error("this instance's key set has no engine ring");
  const refused: string[] = [];
  const way = await egress(host.base, engineKeys, refused);
  const b = await bucket();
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
          BACKUP_R2_ENDPOINT: b.endpoint,
          BACKUP_R2_BUCKET: "backups",
          BACKUP_R2_ACCESS_KEY_ID: "id",
          BACKUP_R2_SECRET_ACCESS_KEY: "secret",
        },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    const code = await new Promise<number | null>((r) =>
      run.on("exit", (c) => r(c)),
    );
    log(
      `the run exited ${String(code)} after ${String(way.calls())} calls through the egress`,
    );
    if (code !== 0) failures.push(`backup-scheduled.ts exited ${String(code)}`);
    for (const r of refused)
      failures.push(`refused as outside a backup's reads: ${r}`);

    const back = join(work, "back");
    const d = await download(
      HOST,
      back,
      s3Target({
        endpoint: b.endpoint,
        bucket: "backups",
        accessKeyId: "id",
        secretAccessKey: "secret",
      }),
      verifyExport,
    );
    log(
      `downloaded and verified ${String(d.repositories.length)} repositories`,
    );
    // Every repository the administrator sees is in the copy.
    const seen = (await (
      await fetch(`${host.base}/api/admin/repos?limit=500`, {
        headers: { authorization: `Bearer ${host.admin}` },
      })
    ).json()) as { full_name: string }[];
    const missing = seen
      .map((r) => r.full_name)
      .filter((n) => !d.repositories.includes(n));
    if (missing.length > 0)
      failures.push(`not in the copy: ${missing.join(", ")}`);
    // And the accounts, agents included.
    const accounts =
      readFileSync(join(back, "accounts.jsonl"), "utf8").trim().split("\n")
        .length - 1;
    log(`the copy holds ${String(accounts)} accounts`);
    if (accounts < PEOPLE.length + 1)
      failures.push(`only ${String(accounts)} accounts in the copy`);
  } finally {
    await way.close();
    await b.close();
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
  log(`FAILED: ${(e as Error).stack ?? String(e)} (work kept in ${work})`);
  process.exitCode = 1;
}
