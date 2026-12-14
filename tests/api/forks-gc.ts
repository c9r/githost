#!/usr/bin/env node
// A parent repacks and collects its old packs while a fork still lists one of them: the
// network's ledger must keep that pack in R2, and the fork must still clone whole.
//
// The collection waits 15 minutes after a repack, so this serves its own host with the demo
// clock (GITHOST_DEV_CLOCK=1, apps/gateway/src/devclock.ts) and runs the parent's repack with
// the clock 20 minutes behind; back on the real clock the merged packs are already due.
// (Behind, not ahead: Durable Object alarms fire at real times, so a clock ahead would push
// them into the future.) run.ts runs this as a child on a free port of its own.
//   PORT=8791 node tests/api/forks-gc.ts [--serve]
import { execFile, spawn } from "node:child_process";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import { startFakeRunner } from "./fake-runner.ts";
import type { ChildProcess } from "node:child_process";
import type { ShResult } from "./types.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";

/** GET /api/v3/repos/:repo/forks/network: the pack ledger. */
interface Network {
  key: string;
  packs: string[];
  garbage: string[];
  holders: Record<string, string[]>;
}
/** A principal or user made through POST /api/principals or /api/users. */
interface Account {
  name: string;
  token: string;
}
/** A repository from POST /api/repos. */
interface Made {
  url: string;
  full_name: string;
}
interface Msg {
  message: string;
}
/** The options `ok` below reads (and the ones its callers pass that it ignores). */
interface OkOpts {
  auth?: string;
  body?: unknown;
  headers?: Record<string, string>;
  raw?: string;
}

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
// --serve: PORT if given (and free), else a free port; without --serve, the host already at PORT.
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8791);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-forks-gc-"),
);
let failures = 0;
// CI's runner, played by the deletion check below through /internal/ci/* (as in ci.ts).
const runner = await startFakeRunner();

const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq = (a: unknown, b: unknown, what: string): void =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
async function check(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}
const sh = (cmd: string, args: string[], cwd?: string) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      cmd,
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
        },
      },
      (err, stdout, stderr) =>
        resolve({
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
async function ok<T = unknown>(
  method: string,
  path: string,
  { auth = `Bearer ${TOKEN}`, body }: OkOpts = {},
): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: auth,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text !== "" ? JSON.parse(text) : null) as T;
}
const remote = (repo: string, a: Account) =>
  `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${repo}.git`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Polls `fn` until it has an answer: false or null is "not yet".
async function until<T>(
  what: string,
  fn: () => Promise<T | false | null>,
  ms = 30_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== false && v !== null) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  await serveSlot();
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_DEV_CLOCK: "1",
      RUNNER_URL: runner.url,
      INTERNAL_SECRET: runner.secret,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)),
    );
  });
  return child;
}

async function main() {
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `gc${Date.now().toString(36)}`;
  const mk = async (name: string) =>
    ok<Account>("POST", "/api/principals", {
      body: { name: `${name}-${R}`, kind: "agent" },
    });
  const alice = await mk("alice");
  const rita = await mk("rita");
  const parent = `gcp-${R}`;
  const forkName = `gcf-${R}`;
  const fork = `${rita.name}/${forkName}`; // forks go to the forker's namespace
  await ok("POST", "/api/repos", {
    body: { name: parent, writers: [alice.name], readers: [rita.name] },
  });
  const net = (r: string) =>
    ok<Network>(
      "GET",
      `/api/v3/repos/${r.includes("/") ? r : `acceptance/${r}`}/forks/network`,
    );
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  const push = async (i: number) => {
    writeFileSync(join(work, `f${i}.txt`), `${i}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `c${i}`);
    await git(work, "push", "-q", remote(parent, alice), "main");
  };
  const fsckClone = async (repo: string, who: Account, name: string) => {
    const d = join(tmp, name);
    await git(tmp, "clone", "-q", remote(repo, who), d);
    const r = await sh("git", ["fsck", "--strict", "--no-dangling"], d);
    expect(r.code === 0, `fsck ${repo}: ${r.stderr}`);
    return git(d, "rev-parse", "HEAD");
  };

  try {
    await check(
      "a parent's repack and collection keep the packs its fork lists",
      async () => {
        await push(0);
        const [shared] = (await net(parent)).packs;
        await ok("POST", `/api/v3/repos/acceptance/${parent}/forks`, {
          auth: `Bearer ${rita.token}`,
          body: { name: forkName },
        });
        const fk = await net(fork);
        eq(fk.packs, [shared], "the fork lists the parent's pack");
        expect(shared !== undefined, "the parent's pack");
        // The ledger names holders by storage key (r<id>), which renames don't change.
        const pk = (await net(parent)).key;
        const holders = (await net(parent)).holders[shared];
        expect(holders !== undefined, `ledger holders of ${shared}`);
        eq([...holders].sort(), [fk.key, pk].sort(), "ledger holders");

        // Repack the parent with the clock 20 minutes behind: 9 more packs make 10 > 8.
        await ok("PUT", "/api/dev/clock", {
          body: { at: new Date(Date.now() - 20 * 60_000).toISOString() },
        });
        for (let i = 1; i <= 9; i++) await push(i);
        const after = await until("the parent's repack", async () => {
          const n = await net(parent);
          return !n.packs.includes(shared) && n.garbage.includes(shared)
            ? n
            : null;
        });
        const doomed = after.garbage.filter((k) => k !== shared);
        expect(
          doomed.length > 0,
          "the repack merged packs only the parent held",
        );
        // Back on the real clock, the merged packs are past their grace: collection runs.
        await ok("PUT", "/api/dev/clock", { body: { at: null } });
        await until(
          "the parent's collection",
          async () => (await net(parent)).garbage.length === 0,
        );
        // The fork's clone reads the shared pack from R2: it is still there.
        const head = await fsckClone(fork, rita, "fork");
        eq(head.length, 40, "fork head");
        await fsckClone(parent, alice, "parent");
        // The parent let go; the fork still holds the shared pack, and nobody holds the others.
        const h = (await net(fork)).holders;
        eq(h[shared], [fk.key], "shared pack held by the fork alone");
        const p = await net(parent);
        for (const k of doomed) {
          const held = p.holders[k];
          expect(held === undefined || held.length === 0, `${k} still held`);
        }
      },
    );

    // platform (accounts increment 3): deleting a parent never deletes packs its fork lists.
    await check(
      "deleting a parent releases its packs to the network: the fork still clones whole",
      async () => {
        const dora = await ok<Account>("POST", "/api/users", {
          body: { login: `dora-${R}` },
        });
        const proj = await ok<Made>("POST", "/api/repos", {
          auth: `Bearer ${dora.token}`,
          body: { owner: dora.name, name: "proj" },
        });
        const full = `${dora.name}/proj`;
        await ok(
          "PATCH",
          `/api/v3/user/repository_invitations/${(await ok<{ invitation: { id: number } }>("PUT", `/api/repos/${encodeURIComponent(full)}/grants/${rita.name}`, { auth: `Bearer ${dora.token}`, body: { role: "read" } })).invitation.id}`,
          { auth: `Bearer ${rita.token}` },
        );
        const pw = join(tmp, "dora");
        await git(tmp, "init", "-q", "-b", "main", pw);
        writeFileSync(join(pw, "a.txt"), "a\n");
        await git(pw, "add", ".");
        await git(pw, "commit", "-qm", "a");
        const dremote = `http://${dora.name}:${encodeURIComponent(dora.token)}@127.0.0.1:${PORT}${new URL(proj.url).pathname}`;
        await git(pw, "push", "-q", dremote, "main");
        const [shared] = (await net(full)).packs;
        const pk = (await net(full)).key;
        await ok("POST", `/api/v3/repos/${full}/forks`, {
          auth: `Bearer ${rita.token}`,
          body: { name: `df-${R}` },
        });
        const forkFull = `${rita.name}/df-${R}`;
        const fk = await net(forkFull);
        eq(fk.packs, [shared], "the fork lists the parent's pack");
        expect(shared !== undefined, "the parent's pack");
        // A pack only the parent holds: pushed after the fork.
        writeFileSync(join(pw, "b.txt"), "b\n");
        await git(pw, "add", ".");
        await git(pw, "commit", "-qm", "b");
        await git(pw, "push", "-q", dremote, "main");
        const own = (await net(full)).packs.find((k) => k !== shared);
        expect(own !== undefined, "the parent's own pack");
        // Delete with the clock 20 minutes behind, so the 15-minute grace is over on the real clock.
        await ok("PUT", "/api/dev/clock", {
          body: { at: new Date(Date.now() - 20 * 60_000).toISOString() },
        });
        await ok("DELETE", `/api/repos/${encodeURIComponent(full)}`, {
          auth: `Bearer ${dora.token}`,
        });
        await ok("PUT", "/api/dev/clock", { body: { at: null } });
        await until("the parent's release to the ledger", async () => {
          const h = (await net(forkFull)).holders;
          return JSON.stringify(h[shared]) === JSON.stringify([fk.key]) &&
            !(own in h)
            ? h
            : null;
        });
        expect(pk !== fk.key, "distinct holders");
        const head = await fsckClone(forkFull, rita, "fork-of-deleted");
        eq(head.length, 40, "fork head");
        // merge-upstream has no parent now.
        const upstream = () =>
          fetch(`${BASE}/api/v3/repos/${forkFull}/merge-upstream`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${rita.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ branch: "main" }),
          });
        eq(
          (await upstream()).status,
          404,
          "merge-upstream with the parent deleted",
        );
        // A repository made later under the parent's name is not the parent (the fork knows its
        // parent's id): rita may read it, it has a main, and merge-upstream still answers 404.
        const again = await ok<Made>("POST", "/api/repos", {
          auth: `Bearer ${dora.token}`,
          body: { owner: dora.name, name: "proj" },
        });
        await ok(
          "PATCH",
          `/api/v3/user/repository_invitations/${(await ok<{ invitation: { id: number } }>("PUT", `/api/repos/${encodeURIComponent(full)}/grants/${rita.name}`, { auth: `Bearer ${dora.token}`, body: { role: "read" } })).invitation.id}`,
          { auth: `Bearer ${rita.token}` },
        );
        const aremote = `http://${dora.name}:${encodeURIComponent(dora.token)}@127.0.0.1:${PORT}${new URL(again.url).pathname}`;
        await git(pw, "push", "-q", aremote, "main");
        const r = await upstream();
        eq(
          [r.status, ((await r.json()) as Msg).message],
          [404, "the parent repository no longer exists"],
          "merge-upstream with the parent's name taken again",
        );
      },
    );

    // ci (r<id> keys): a deleted repository's CI objects in R2 (whole logs, live parts, artifacts,
    // summaries, all under its storage key) are swept, and a new repository of the name sees none.
    await check(
      "deleting a repository sweeps its CI logs, live log parts, artifacts and summaries; a new one of the name starts with no runs",
      async () => {
        const cora = await ok<Account>("POST", "/api/users", {
          body: { login: `cora-${R}` },
        });
        const auth = `Bearer ${cora.token}`;
        const made = await ok<Made>("POST", "/api/repos", {
          auth,
          body: { owner: cora.name, name: "built" },
        });
        const full = made.full_name;
        const enc = encodeURIComponent(full);
        const V3 = `/api/v3/repos/${full}`;
        const cw = join(tmp, "cora");
        await git(tmp, "init", "-q", "-b", "main", cw);
        mkdirSync(join(cw, ".github/workflows"), { recursive: true });
        writeFileSync(
          join(cw, ".github/workflows/b.yml"),
          'name: B\non: workflow_dispatch\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: "true"\n',
        );
        await git(cw, "add", ".");
        await git(cw, "commit", "-qm", "wf");
        await git(
          cw,
          "push",
          "-q",
          `http://${cora.name}:${encodeURIComponent(cora.token)}@127.0.0.1:${PORT}${new URL(made.url).pathname}`,
          "main",
        );
        const key = (await net(full)).key;
        expect(/^r\d+$/.test(key), `storage key ${key}`);

        // The runner's side: a run with a finished job (whole log, summary, artifact) and a running one (a live part).
        const from = runner.dispatches.length;
        await ok("POST", `${V3}/actions/workflows/b.yml/dispatches`, {
          auth,
          body: { ref: "main" },
        });
        const d = await until(
          "the dispatch",
          async () =>
            runner.dispatches.slice(from).find((x) => x.repo === full) ?? null,
        );
        const internal = async <T = unknown>(
          method: string,
          path: string,
          body?: unknown,
          raw?: string,
        ): Promise<T> => {
          const res = await fetch(BASE + path, {
            method,
            headers: {
              "x-githost-secret": runner.secret,
              ...(raw === undefined
                ? { "content-type": "application/json" }
                : {}),
            },
            body: raw ?? (body === undefined ? null : JSON.stringify(body)),
          });
          const text = await res.text();
          if (res.status >= 300)
            throw new Error(`${method} ${path} → ${res.status} ${text}`);
          return (text !== "" ? JSON.parse(text) : null) as T;
        };
        const reg = await internal<{ jobIds: Record<string, string> }>(
          "POST",
          "/internal/ci/runs",
          {
            dispatchId: d.dispatchId,
            repo: d.repo,
            workflowPath: ".github/workflows/b.yml",
            workflowName: "B",
            sha: d.sha,
            ref: d.ref,
            event: d.event,
            actor: d.actor,
            jobs: [
              { key: "a", name: "a", needs: [] },
              { key: "b", name: "b", needs: [] },
            ],
          },
        );
        const [ja, jb] = [reg.jobIds.a!, reg.jobIds.b!];
        const now = new Date().toISOString();
        for (const j of [ja, jb])
          await internal("POST", `/internal/ci/jobs/${full}/${j}`, {
            status: "in_progress",
            startedAt: now,
            steps: [],
          });
        await internal(
          "POST",
          `/internal/ci/logs/${full}/${jb}/0`,
          undefined,
          "still going\n",
        );
        await internal(
          "PUT",
          `/internal/ci/logs/${full}/${ja}`,
          undefined,
          "done\n",
        );
        await internal(
          "PUT",
          `/internal/ci/summaries/${full}/${ja}`,
          undefined,
          "## ok\n",
        );
        const A = `/internal/ci/artifacts/${full}/${ja}`;
        const c = await internal<{ artifactId: string; uploadId: string }>(
          "POST",
          A,
          { name: "bin", size: 5 },
        );
        const pr = await fetch(`${BASE}${A}/${c.artifactId}/parts/1`, {
          method: "PUT",
          headers: {
            "x-githost-secret": runner.secret,
            "x-githost-upload-id": c.uploadId,
          },
          body: "bytes",
        });
        expect(pr.status === 200, `part: ${pr.status}`);
        await internal("POST", `${A}/${c.artifactId}/complete`, {
          uploadId: c.uploadId,
          parts: [await pr.json()],
        });
        await internal("POST", `/internal/ci/jobs/${full}/${ja}`, {
          status: "completed",
          conclusion: "success",
          completedAt: now,
          steps: [],
        });

        const r2 = async (prefix: string) =>
          (
            await ok<{ keys: string[] }>(
              "GET",
              `/api/dev/r2?prefix=${encodeURIComponent(prefix)}`,
            )
          ).keys;
        // Administrators only, a prefix required, keys only.
        eq(
          (
            await fetch(`${BASE}/api/dev/r2?prefix=ci/`, {
              headers: { authorization: auth },
            })
          ).status,
          401,
          "R2 listing as a user",
        );
        eq(
          (
            await fetch(`${BASE}/api/dev/r2`, {
              headers: { authorization: `Bearer ${TOKEN}` },
            })
          ).status,
          400,
          "R2 listing without a prefix",
        );
        const stored = await r2(`ci/${key}/`);
        eq(
          stored.sort(),
          [
            `ci/${key}/artifacts/${c.artifactId}.zip`,
            `ci/${key}/logs/${ja}`,
            `ci/${key}/summaries/${ja}`,
          ].sort(),
          "CI objects under the storage key",
        );
        eq(
          await r2(`ci/live/${key}/`),
          [`ci/live/${key}/${jb}/0`],
          "the running job's live part",
        );

        // Delete with the clock 20 minutes behind, so the 15-minute grace is over on the real clock.
        await ok("PUT", "/api/dev/clock", {
          body: { at: new Date(Date.now() - 20 * 60_000).toISOString() },
        });
        await ok("DELETE", `/api/repos/${enc}`, { auth });
        await ok("PUT", "/api/dev/clock", { body: { at: null } });
        await ok("POST", "/api/repos", {
          auth,
          body: { owner: cora.name, name: "built" },
        });
        const key2 = (await net(full)).key;
        expect(key2 !== key, `a new storage key (${key2})`);
        eq(
          (
            await ok<{ total_count: number }>("GET", `${V3}/actions/runs`, {
              auth,
            })
          ).total_count,
          0,
          "the new repository has no runs",
        );
        eq(
          (
            await ok<{ total_count: number }>(
              "GET",
              `${V3}/actions/artifacts`,
              { auth },
            )
          ).total_count,
          0,
          "and no artifacts",
        );
        const jr = await fetch(`${BASE}${V3}/actions/jobs/${ja}/logs`, {
          headers: { authorization: auth },
        });
        eq(jr.status, 404, "the old job's log through the new repository");
        await until(
          "the sweep of ci/ and ci/live/",
          async () =>
            (await r2(`ci/${key}/`)).length === 0 &&
            (await r2(`ci/live/${key}/`)).length === 0,
        );
      },
    );

    await check(
      "a secret force-pushed off the default branch is in no search segment in storage",
      async () => {
        const name = `gcs-${R}`;
        await ok("POST", "/api/repos", {
          body: { name, writers: [alice.name], readers: [] },
        });
        const d = join(tmp, "secret");
        await git(tmp, "init", "-q", "-b", "main", d);
        // The secret comes in one push with a large file, so it sits in the large segment: the
        // force-push's small segment would never be merged with it, and only a rebuild drops it.
        writeFileSync(
          join(d, "big.txt"),
          Array.from({ length: 4000 }, (_, i) => `line ${i} of filler\n`).join(
            "",
          ),
        );
        await git(d, "add", ".");
        await git(d, "commit", "-qm", "base");
        const base = await git(d, "rev-parse", "HEAD");
        const secret = `sekrit-${R}-hunter2`;
        writeFileSync(join(d, "env.txt"), `TOKEN=${secret}\n`);
        await git(d, "add", ".");
        await git(d, "commit", "-qm", "oops");
        await git(d, "push", "-q", remote(name, alice), "main");
        const indexed = (oid: string) =>
          until(`the index at ${oid}`, async () => {
            const st = await ok<{ indexed: string | null }>(
              "GET",
              `/api/v3/search/index/${name}`,
              { auth: `Bearer ${alice.token}` },
            );
            return st.indexed === oid;
          });
        await indexed(await git(d, "rev-parse", "HEAD"));
        const { key } = await net(name);
        const holding = async () => {
          const { keys } = await ok<{ keys: string[] }>(
            "GET",
            `/api/dev/r2?prefix=${encodeURIComponent(`search/${key}/`)}`,
          );
          const out: string[] = [];
          for (const k of keys) {
            const r = await fetch(
              `${BASE}/api/dev/r2?key=${encodeURIComponent(k)}`,
              { headers: { authorization: `Bearer ${TOKEN}` } },
            );
            if (r.status === 404) continue; // dropped between the list and the get
            expect(r.status === 200, `GET ${k}: ${r.status}`);
            if (Buffer.from(await r.arrayBuffer()).includes(secret))
              out.push(k);
          }
          return out;
        };
        expect(
          (await holding()).length > 0,
          "the pushed secret is in a search segment (the check can see it)",
        );
        await git(d, "reset", "-q", "--hard", base);
        writeFileSync(join(d, "other.txt"), "after the force-push\n");
        await git(d, "add", ".");
        await git(d, "commit", "-qm", "redo");
        // The rebuild supersedes every old segment, which then waits out its grace period: run
        // the index 20 minutes in the past, so the grace has passed when the clock comes back.
        await ok("PUT", "/api/dev/clock", {
          body: { at: new Date(Date.now() - 20 * 60_000).toISOString() },
        });
        try {
          await git(d, "push", "-q", "--force", remote(name, alice), "main");
          await indexed(await git(d, "rev-parse", "HEAD"));
        } finally {
          await ok("PUT", "/api/dev/clock", { body: { at: null } });
        }
        // No further push: the Repo DO's alarm deletes them on its own.
        await until(
          "no search segment holds the secret",
          async () => (await holding()).length === 0,
        );
      },
    );

    await check(
      "deleting a repository outside a network sweeps every prefix under its key: packs, release assets, imports, search",
      async () => {
        const r2 = async (prefix: string) =>
          (
            await ok<{ keys: string[] }>(
              "GET",
              `/api/dev/r2?prefix=${encodeURIComponent(prefix)}`,
            )
          ).keys;
        const eve = await ok<Account>("POST", "/api/users", {
          body: { login: `eve-${R}` },
        });
        const auth = `Bearer ${eve.token}`;
        const made = await ok<Made>("POST", "/api/repos", {
          auth,
          body: { owner: eve.name, name: "solo" },
        });
        const full = `${eve.name}/solo`;
        const w = join(tmp, "eve");
        await git(tmp, "init", "-q", "-b", "main", w);
        writeFileSync(join(w, "e.txt"), "e\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "e");
        await git(
          w,
          "push",
          "-q",
          `http://${eve.name}:${encodeURIComponent(eve.token)}@127.0.0.1:${PORT}${new URL(made.url).pathname}`,
          "main",
        );
        const V = `/api/v3/repos/${full}`;
        const rel = await ok<{ id: number }>("POST", `${V}/releases`, {
          auth,
          body: { tag_name: "v1", target_commitish: "main" },
        });
        await ok("POST", `${V}/releases/${rel.id}/assets?name=e.txt`, {
          auth,
          headers: { "content-type": "text/plain" },
          raw: "asset\n",
        });
        const key = (await net(full)).key;
        // A second repository, one pack and no repacks: its objects must outlive the sweep.
        const keep = await ok<Made>("POST", "/api/repos", {
          auth,
          body: { owner: eve.name, name: "keep" },
        });
        await git(
          w,
          "push",
          "-q",
          `http://${eve.name}:${encodeURIComponent(eve.token)}@127.0.0.1:${PORT}${new URL(keep.url).pathname}`,
          "main",
        );
        const other = (await net(`${eve.name}/keep`)).key;
        const prefixes = [
          `packs/${key}/`,
          `assets/${key}/`,
          `tmp/imports/${key}/`,
          `search/${key}/`,
        ];
        expect(
          (await r2(`packs/${key}/`)).length > 0,
          "its packs are stored under its key",
        );
        expect(
          (await r2(`assets/${key}/`)).length > 0,
          "its release asset is stored under its key",
        );
        const others = await r2(`packs/${other}/`);
        expect(others.length > 0, "another repository's packs");

        await ok("PUT", "/api/dev/clock", {
          body: { at: new Date(Date.now() - 20 * 60_000).toISOString() },
        });
        await ok("DELETE", `/api/repos/${encodeURIComponent(full)}`, { auth });
        await ok("PUT", "/api/dev/clock", { body: { at: null } });
        await until(
          "the sweep of packs/, assets/, tmp/imports/ and search/",
          async () => {
            for (const p of prefixes)
              if ((await r2(p)).length > 0) return false;
            return true;
          },
        );
        eq(
          (await r2(`packs/${other}/`)).sort(),
          others.sort(),
          "another repository's packs are untouched",
        );
      },
    );
  } finally {
    await ok("PUT", "/api/dev/clock", { body: { at: null } }).catch(() => {});
    if (server !== null) process.kill(-server.pid!, "SIGTERM");
    runner.close();
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures > 0 ? `${failures} failed` : "all passed");
  process.exit(failures > 0 ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(2);
});
