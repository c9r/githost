#!/usr/bin/env node
// The engine's size by object count, end to end (apps/gateway/src/engine-size.ts; ARCHITECTURE.md
// "Engine sizing and the awake set"): an empty repository's first push fits whatever its size; a
// push that would take a small repository past its engine's class is refused in git's own terms
// ("push again"), and the same push again lands on the larger class, attributed in the log. A
// repository whose packs outgrow its class's bytes moves up by itself: its next push, past the
// small class's object limit, lands on the first try. Concurrent clones the engine serves take
// none of its disk: their packs stream to R2 as they're written (when this script serves the host,
// so it can watch the engine's data directory).
//
// It serves its own host with tiny classes (GITHOST_ENGINE_CLASS_OBJECTS=20,100000: "basic"
// holds 20 objects; GITHOST_ENGINE_CLASS_BYTES=20000,1000000000: and 20 KB of packs), so other
// parts' pushes never meet them.
//   node tests/api/engine-size.ts --serve        (or PORT=… against a host served with that setting)
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import { oldGateway } from "../../scripts/old-gateway.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-engine-size-"));
const TOKEN = process.env.ACCEPTANCE_TOKEN ?? `es-${Date.now()}`;
const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
let server: ChildProcess | null = null;
/** Stop serve's process group, if this run started one. */
function stopServer(): void {
  if (server?.pid === undefined) return;
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    // already gone
  }
}
let failed = 0;
/** The served host's state; its engine's data is `engine/` (scripts/serve.ts). */
const state = join(tmp, "state");

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn(process.execPath, oldGateway(), {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_ENGINE_CLASS_OBJECTS: "20,100000",
      GITHOST_ENGINE_CLASS_BYTES: "20000,1000000000",
      // Kept under this run's scratch directory, so the engine's disk can be watched.
      GITHOST_STATE_DIR: state,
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
  }).catch((e: unknown) => {
    // A serve that never got ready is stopped here: nothing else holds it.
    if (child.pid !== undefined && child.exitCode === null)
      process.kill(-child.pid, "SIGTERM");
    throw e;
  });
  return child;
}

async function admin<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}

/** Run git; never throws: its exit code and both streams. */
function git(
  cwd: string,
  ...args: string[]
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (e, stdout, stderr) =>
        resolve({
          code: e === null ? 0 : typeof e.code === "number" ? e.code : 1,
          out: `${stdout}${stderr}`,
        }),
    );
  });
}

async function check(name: string, f: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await f();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}

function expect(ok: boolean, why: string): void {
  if (!ok) throw new Error(why);
}

/** Commit `n` new files of distinct content (a blob each, one tree, one commit). */
async function commitFiles(dir: string, tag: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++)
    writeFileSync(join(dir, `${tag}-${i}.txt`), `${tag} ${i} ${Date.now()}\n`);
  await git(dir, "add", "-A");
  const c = await git(
    dir,
    "-c",
    "user.name=es",
    "-c",
    "user.email=es@example.com",
    "commit",
    "-qm",
    tag,
  );
  expect(c.code === 0, `commit ${tag}: ${c.out}`);
}

async function main(): Promise<void> {
  if (process.argv.includes("--serve")) server = await serve();
  const R = `es${Date.now().toString(36)}`;
  const a = await admin<{ name: string; token: string }>("/acceptance/agents", {
    name: `pusher-${R}`,
  });
  const repo = await admin<{ url: string }>("/acceptance/repos", {
    name: `sized-${R}`,
    writers: [a.name],
    readers: [],
  });
  const url = repo.url.replace("://", `://${a.name}:${a.token}@`);
  const dir = join(tmp, "work");
  await git(tmp, "init", "-q", "-b", "main", dir);
  await git(dir, "remote", "add", "origin", url);

  await check(
    "engine size: an empty repository's first push fits whatever its size (it starts the largest class)",
    async () => {
      // 30 files: 32 objects, past "basic"'s 20.
      await commitFiles(dir, "first", 30);
      const p = await git(dir, "push", "-q", "origin", "main");
      expect(p.code === 0, `first push refused: ${p.out}`);
    },
  );

  await check(
    "engine size: past its class, a push is refused in git's terms, says push again, and the same push again lands",
    async () => {
      // A second repository, small (3 objects), so its engine starts as "basic".
      const small = await admin<{ url: string }>("/acceptance/repos", {
        name: `small-${R}`,
        writers: [a.name],
        readers: [],
      });
      const s = join(tmp, "small");
      await git(tmp, "init", "-q", "-b", "main", s);
      await git(
        s,
        "remote",
        "add",
        "origin",
        small.url.replace("://", `://${a.name}:${a.token}@`),
      );
      await commitFiles(s, "seed", 1);
      const seed = await git(s, "push", "-q", "origin", "main");
      expect(seed.code === 0, `seed push: ${seed.out}`);
      // Another small push: the repository's count (3) is now known, and 3 + 3 fits "basic".
      await commitFiles(s, "small", 1);
      const fits = await git(s, "push", "-q", "origin", "main");
      expect(
        fits.code === 0,
        `a push within the class was refused: ${fits.out}`,
      );
      // 25 files: 27 objects on top of 6, past 20.
      await commitFiles(s, "big", 25);
      const refused = await git(s, "push", "origin", "main");
      expect(
        refused.code !== 0,
        `the push past the class landed: ${refused.out}`,
      );
      expect(
        /push again/.test(refused.out),
        `the refusal doesn't say to push again: ${refused.out}`,
      );
      const again = await git(s, "push", "-q", "origin", "main");
      expect(again.code === 0, `pushing again was refused too: ${again.out}`);
      const log = (await (
        await fetch(`${BASE}/acceptance/repos/small-${R}/log`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).json()) as { agent: string; ref: string; new: string }[];
      const tip = (await git(s, "rev-parse", "HEAD")).out.trim();
      expect(
        log.length === 3 &&
          log.at(-1)?.new === tip &&
          log.every((e) => e.agent === a.name),
        `the log should hold 3 updates by ${a.name}, the last to ${tip}: ${JSON.stringify(log)}`,
      );
    },
  );

  await check(
    "engine size: a chunked push of many refs past its class still reads the refusal (the engine drains the body), and pushing again lands",
    async () => {
      // As githost.ai saw it: a push of branches and tags, its body over git's http.postBuffer, so
      // sent chunked. The engine refuses it after the pack's header; unless it reads the rest of
      // the body first, git writes into a closed connection and prints only "unexpected
      // disconnect while reading sideband packet".
      const many = await admin<{ url: string }>("/acceptance/repos", {
        name: `many-${R}`,
        writers: [a.name],
        readers: [],
      });
      const m = join(tmp, "many");
      await git(tmp, "init", "-q", "-b", "main", m);
      await git(
        m,
        "remote",
        "add",
        "origin",
        many.url.replace("://", `://${a.name}:${a.token}@`),
      );
      await commitFiles(m, "seed", 1);
      expect(
        (await git(m, "push", "-q", "origin", "main")).code === 0,
        "seed push",
      );
      await commitFiles(m, "small", 1);
      expect(
        (await git(m, "push", "-q", "origin", "main")).code === 0,
        "small push",
      );
      // 10 branches and their tags, each with 200 KB that doesn't compress: a body of about 2 MB,
      // more than the connection buffers, so git is still sending when the engine refuses.
      for (let i = 0; i < 10; i++) {
        await git(m, "checkout", "-q", "-B", `b${i}`, "main");
        writeFileSync(join(m, `b${i}.bin`), randomBytes(200_000));
        await commitFiles(m, `b${i}`, 1);
        await git(m, "tag", `v${i}`);
      }
      const push = () =>
        git(
          m,
          "-c",
          "http.postBuffer=1024",
          "push",
          "origin",
          "refs/heads/*:refs/heads/*",
          "refs/tags/*:refs/tags/*",
        );
      const refused = await push();
      expect(
        refused.code !== 0,
        `the push past the class landed: ${refused.out}`,
      );
      expect(
        /push again/.test(refused.out),
        `git didn't read the refusal: ${refused.out}`,
      );
      const again = await push();
      expect(again.code === 0, `pushing again was refused too: ${again.out}`);
    },
  );

  await check(
    "engine size: a repository whose packs outgrow its class's bytes moves up, with no refusal",
    async () => {
      const grow = await admin<{ url: string }>("/acceptance/repos", {
        name: `grow-${R}`,
        writers: [a.name],
        readers: [],
      });
      const g = join(tmp, "grow");
      await git(tmp, "init", "-q", "-b", "main", g);
      await git(
        g,
        "remote",
        "add",
        "origin",
        grow.url.replace("://", `://${a.name}:${a.token}@`),
      );
      await commitFiles(g, "seed", 1);
      const seed = await git(g, "push", "-q", "origin", "main");
      expect(seed.code === 0, `seed push: ${seed.out}`);
      // On basic, four clones the engine serves at once (shallow ones always are) each stream
      // their pack in one 16 MiB part (the engine's UPLOAD_PART), and all four land.
      const seedTip = (await git(g, "rev-parse", "HEAD")).out.trim();
      const seedUrl = grow.url.replace("://", `://${a.name}:${a.token}@`);
      const onBasic = await Promise.all(
        [1, 2, 3, 4].map(async (i) => {
          const dir = join(tmp, `basic-${i}`);
          const c = await git(tmp, "clone", "-q", "--depth", "1", seedUrl, dir);
          return {
            ...c,
            head: (await git(dir, "rev-parse", "HEAD")).out.trim(),
          };
        }),
      );
      for (const c of onBasic)
        expect(
          c.code === 0 && c.head === seedTip,
          `a shallow clone on basic: ${c.out} ${c.head}`,
        );
      // Few objects, many bytes: 64 KB that doesn't compress, past "basic"'s 20 KB of packs.
      writeFileSync(join(g, "blob.bin"), randomBytes(64 * 1024));
      await git(g, "add", "-A");
      await git(
        g,
        "-c",
        "user.name=es",
        "-c",
        "user.email=es@example.com",
        "commit",
        "-qm",
        "blob",
      );
      const heavy = await git(g, "push", "-q", "origin", "main");
      expect(heavy.code === 0, `the heavy push: ${heavy.out}`);
      // 27 objects on top of 6, past basic's 20: on basic it would be refused. The call says the
      // packs' 64 KB, so it runs on standard-1, which holds it.
      await commitFiles(g, "many", 25);
      const many = await git(g, "push", "origin", "main");
      expect(
        many.code === 0,
        `refused, as if still on the class its bytes outgrew: ${many.out}`,
      );

      // Clones the engine serves (shallow ones always are) write nothing to its disk, however
      // many run at once: each pack streams to R2 in parts. Checked only on a host this run
      // serves, by polling the engine's data directory: its tmp/ for any clone's temporary, and,
      // as the poll's control, the cache's packs, which the push before the clones must grow.
      if (server === null) return;
      const engine = join(state, "engine");
      // The cache's pack files by name: a repack the pushes before set off may retire several as
      // the push lands, so the control is a name that wasn't there, not a count that grew.
      const packs = (): Set<string> => {
        const names = new Set<string>();
        for (const r of existsSync(engine) ? readdirSync(engine) : []) {
          const dir = join(engine, r, "objects", "pack");
          if (existsSync(dir))
            for (const f of readdirSync(dir))
              if (f.endsWith(".pack")) names.add(`${r}/${f}`);
        }
        return names;
      };
      const temporaries = new Set<string>();
      let polls = 0;
      const poll = setInterval(() => {
        polls++;
        const tmpDir = join(engine, "tmp");
        if (!existsSync(tmpDir)) return;
        for (const f of readdirSync(tmpDir))
          if (f.includes("fetch-")) temporaries.add(f);
      }, 10);
      try {
        const before = packs();
        writeFileSync(join(g, "big.bin"), randomBytes(8 * 1024 * 1024));
        await git(g, "add", "-A");
        await git(
          g,
          "-c",
          "user.name=es",
          "-c",
          "user.email=es@example.com",
          "commit",
          "-qm",
          "big",
        );
        const big = await git(g, "push", "-q", "origin", "main");
        expect(big.code === 0, `the 8 MB push: ${big.out}`);
        const tip = (await git(g, "rev-parse", "HEAD")).out.trim();
        const url = grow.url.replace("://", `://${a.name}:${a.token}@`);
        const clones = await Promise.all(
          [1, 2, 3, 4].map(async (i) => {
            const dir = join(tmp, `shallow-${i}`);
            const c = await git(tmp, "clone", "-q", "--depth", "1", url, dir);
            const head = (await git(dir, "rev-parse", "HEAD")).out.trim();
            return { ...c, head };
          }),
        );
        for (const c of clones)
          expect(
            c.code === 0 && c.head === tip,
            `a shallow clone: ${c.out} ${c.head}`,
          );
        // The control, after the clones: the engine adopts a pushed pack into its cache when a
        // later request names it (ensure_packs), and the clones are such requests. Right after
        // the push, it waits on whatever the gateway's alarm asks the engine next, a race.
        expect(
          [...packs()].some((f) => !before.has(f)),
          `the poll's control: the engine's cache gained no pack after the push and the clones (${before.size} before)`,
        );
        expect(polls > 10, `the engine's disk was polled ${polls} times`);
        expect(
          temporaries.size === 0,
          `the engine wrote clones to its disk: ${JSON.stringify([...temporaries])}`,
        );
      } finally {
        clearInterval(poll);
      }
    },
  );
}

try {
  await main();
} catch (e) {
  failed++;
  console.log(`FAIL engine size: ${(e as Error).message}`);
} finally {
  stopServer();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
